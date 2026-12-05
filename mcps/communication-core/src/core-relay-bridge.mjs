import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CoreError, assertExactKeys, digest, identityKey, normalizeIdentity, requireInteger, requireText } from "./contracts.mjs";
import { normalizeHostScope } from "./conversation-directory.mjs";
import * as relayEnvelope from "./relay-envelope.mjs";
import { RemoteCoreDispatcher, createRemoteMachineProviders, isCloudFallbackExhausted, relayErrorMayHaveSent } from "./remote-core-dispatcher.mjs";

export const CORE_RELAY_ADAPTER = "core-remote-relay";
const HOSTS = new Set(["antigravity", "codex", "windsurf"]);
const CATLINK_ID_RE = /^[a-zA-Z0-9_.:-]{1,200}$/;
const MODEL_MODES = Object.freeze({ next_model_boundary: true, when_idle: true });
const REPLY_SCOPE = ["machine_id", "host", "surface", "conversation_id"];
const MAX_RELAY_ATTACHMENTS = 16;
const MAX_RELAY_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const MAX_RELAY_TOTAL_ATTACHMENT_BYTES = 15 * 1024 * 1024 + 512 * 1024;
const MAX_INBOUND_BODY_BYTES = 260000;
const SENSITIVE_DIR_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".kube"]);
const SENSITIVE_FILE_PATTERN = /^(?:\.env(?:\..+)?|mcp_config\.json|auth\.json|cookies?\.(?:json|sqlite|db)|.+\.private\.json|.+\.local\.md|.+\.(?:pem|key|p12|pfx|jks|sqlite|sqlite-wal|sqlite-shm|db))$/iu;
const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
const URI_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const HEX64_RE = /^[a-f0-9]{64}$/iu;
const DEFINITE_PRE_SEND_ERRORS = new Set([
  "relay_frame_too_large",
  "bundle_transport_unavailable",
  "relay_file_route_denied",
  "relay_file_caller_denied",
  "relay_file_request_invalid",
  "relay_file_body_invalid",
  "relay_file_id_conflict",
  "relay_bundle_too_large",
  "relay_bundle_file_count",
  "relay_route_not_found",
  "relay_route_ambiguous",
  "relay_route_drain_expired",
  "relay_route_changed",
  "relay_dedupe_conflict",
  "relay_recipient_disclosure_blocked",
  "invalid_input",
  "forbidden",
  "unsupported_op",
]);

function invalid(message) { return new CoreError("invalid_config", message); }
function forbidden(reasonCode = "relay_route_forbidden", message = "这条跨机路线或对话未获授权") {
  return new CoreError("forbidden", message, { expose_message: true, reason_code: reasonCode });
}
function routeIdentity(value) { return [value.relay_key, String(value.group_id), value.route_generation].join("\0"); }
function scopedHost(value) { return [value.machine_id, value.host, value.surface].join("\0"); }
function nativeRealPath(targetPath) {
  let resolved = typeof realpathSync.native === "function" ? realpathSync.native(targetPath) : realpathSync(targetPath);
  if (process.platform === "win32") {
    if (/^\\\\\?\\UNC\\/iu.test(resolved)) {
      throw new CoreError("invalid_input", "不允许使用网络共享路径");
    }
    if (resolved.startsWith("\\\\?\\")) {
      resolved = resolved.slice(4);
    }
    if (resolved.startsWith("\\\\") || resolved.startsWith("//")) {
      throw new CoreError("invalid_input", "不允许使用网络共享路径");
    }
  }
  return resolved;
}
function canonicalForCompare(targetPath) {
  const normalized = path.resolve(targetPath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
function isWithinRoot(fileRealPath, rootRealPath) {
  const rel = path.relative(canonicalForCompare(rootRealPath), canonicalForCompare(fileRealPath));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
function isSensitivePath(realPath) {
  const parts = realPath.split(/[\\/]+/).filter(Boolean);
  for (const segment of parts.slice(0, -1)) {
    if (SENSITIVE_DIR_SEGMENTS.has(segment.toLowerCase())) return true;
  }
  return SENSITIVE_FILE_PATTERN.test(path.basename(realPath));
}
function isDisallowedRawAttachmentRef(raw) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 1024 || raw.trim() !== raw || /[\u0000-\u001f\u007f]/.test(raw)) return true;
  if (raw.startsWith("\\\\") || raw.startsWith("//")) return true;
  if (URI_SCHEME_PREFIX.test(raw) && !WINDOWS_DRIVE_PREFIX.test(raw)) return true;
  return !path.isAbsolute(raw);
}
function validFileName(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 255
    && Buffer.byteLength(value, "utf8") <= 255
    && value === path.basename(value)
    && !/[<>:"/\\|?*\u0000-\u001f\u007f]/.test(value)
    && !/[. ]$/.test(value)
    && value !== "." && value !== ".."
    && !RESERVED_WINDOWS_NAME.test(value);
}
function truncateUtf8(str, maxBytes) {
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const chars = Array.from(str);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(chars.slice(0, mid).join(""), "utf8") <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return chars.slice(0, low).join("");
}
function makeUniqueAttachmentName(baseName, seenCount) {
  if (seenCount <= 1) return baseName;
  const suffix = `_${seenCount}`;
  const rawExt = path.extname(baseName);
  const ext = Buffer.byteLength(rawExt, "utf8") > 64 ? "" : rawExt;
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  const maxStemBytes = Math.max(1, 255 - Buffer.byteLength(suffix, "utf8") - Buffer.byteLength(ext, "utf8"));
  const safeStem = truncateUtf8(stem, maxStemBytes) || "file";
  return `${safeStem}${suffix}${ext}`;
}
function normalizeAllowedRoots(roots) {
  if (roots === undefined || roots === null) return [];
  if (!Array.isArray(roots) || roots.length > 32) throw invalid("跨机附件允许根目录配置无效");
  const seen = new Set();
  const normalized = [];
  for (const root of roots) {
    if (isDisallowedRawAttachmentRef(root)) throw invalid("跨机附件允许根目录配置无效");
    const resolved = path.resolve(root);
    const key = canonicalForCompare(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(resolved);
    }
  }
  return Object.freeze(normalized);
}
function safeDirToken(value) {
  const cleaned = String(value ?? "").replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+|\.+$/g, "").slice(0, 80);
  if (cleaned && !RESERVED_WINDOWS_NAME.test(cleaned)) return cleaned;
  return `req_${digest(String(value ?? "")).slice(0, 24)}`;
}
function sanitizeInboundFileName(rawName, index) {
  const base = path.basename(String(rawName ?? "").replace(/\\/g, "/"));
  let cleaned = base.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]+/g, "_").replace(/[. ]+$/g, "").trim();
  if (!cleaned || cleaned === "." || cleaned === ".." || RESERVED_WINDOWS_NAME.test(cleaned)) {
    cleaned = `attachment_${index + 1}.bin`;
  }
  if (Buffer.byteLength(cleaned, "utf8") > 120) {
    const ext = truncateUtf8(path.extname(cleaned), 24);
    const stem = truncateUtf8(cleaned.slice(0, ext ? -ext.length : cleaned.length), Math.max(1, 120 - Buffer.byteLength(ext, "utf8")));
    cleaned = `${stem}${ext}`;
  }
  return cleaned;
}
function computeFileSha256Sync(filePath) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(65536);
  const fd = openSync(filePath, "r");
  try {
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}
function copyFileVerifiedSync(sourcePath, destPath, { expectedSha256 = null, expectedBytes = null, maxBytes = MAX_RELAY_ATTACHMENT_BYTES } = {}) {
  const srcFd = openSync(sourcePath, "r");
  let dstFd = null;
  try {
    const srcStat = fstatSync(srcFd);
    if (!srcStat.isFile() || srcStat.size <= 0 || srcStat.size > maxBytes) {
      throw new CoreError("invalid_input", "跨机附件文件类型或体积无效");
    }
    if (expectedBytes !== null && srcStat.size !== expectedBytes) {
      throw new CoreError("invalid_input", "跨机附件字节数与校验记录不一致");
    }
    dstFd = openSync(destPath, "wx", 0o600);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(65536);
    let totalBytes = 0;
    for (;;) {
      const bytesRead = readSync(srcFd, buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new CoreError("relay_bundle_too_large", "跨机附件流式读取超出体积上限");
      }
      hash.update(buffer.subarray(0, bytesRead));
      let offset = 0;
      while (offset < bytesRead) {
        offset += writeSync(dstFd, buffer, offset, bytesRead - offset);
      }
    }
    const actualSha256 = hash.digest("hex");
    if (expectedBytes !== null && totalBytes !== expectedBytes) {
      throw new CoreError("invalid_input", "跨机附件实际写入字节数与预期不一致");
    }
    if (expectedSha256 !== null && actualSha256 !== expectedSha256) {
      throw new CoreError("invalid_input", "跨机附件在读取期间发生变动，校验和不一致");
    }
    return { bytes: totalBytes, sha256: actualSha256 };
  } catch (error) {
    if (dstFd !== null) {
      try { closeSync(dstFd); } catch {}
      dstFd = null;
    }
    try { rmSync(destPath, { force: true }); } catch {}
    throw error;
  } finally {
    if (dstFd !== null) {
      try { closeSync(dstFd); } catch {}
    }
    try { closeSync(srcFd); } catch {}
  }
}
function isRetryableRateLimitError(error) {
  if (error?.code !== "relay_rate_limited") return false;
  if (relayErrorMayHaveSent(error)) return false;
  return error?.details?.request_sent === false
    || error?.details?.backoff_until_ms !== undefined
    || error?.outcomeUnknown === false
    || error?.details?.outcome_unknown === false
    || error?.details?.provider_code === "RELAY_RATE_LIMITED";
}
function isDefinitePreSendFailureError(error) {
  const errCode = typeof error?.code === "string" ? error.code : null;
  return DEFINITE_PRE_SEND_ERRORS.has(errCode) && !relayErrorMayHaveSent(error);
}

function fallbackExhaustionFields(value) {
  return value === true ? { cloud_fallback_exhausted: true } : {};
}
function resolveAllowedRelayAttachments(rawRefs, allowedRoots, attachmentLimits = null) {
  const maxFileBytes = Number.isSafeInteger(attachmentLimits?.maxBytes) && attachmentLimits.maxBytes > 0
    ? attachmentLimits.maxBytes
    : MAX_RELAY_ATTACHMENT_BYTES;
  const maxTotalBytes = Number.isSafeInteger(attachmentLimits?.maxTotalBytes) && attachmentLimits.maxTotalBytes >= maxFileBytes
    ? attachmentLimits.maxTotalBytes
    : Math.max(MAX_RELAY_TOTAL_ATTACHMENT_BYTES, maxFileBytes);
  if (!Array.isArray(rawRefs) || rawRefs.length === 0) return [];
  if (rawRefs.length > MAX_RELAY_ATTACHMENTS) {
    throw new CoreError("invalid_input", `跨机单条消息最多支持 ${MAX_RELAY_ATTACHMENTS} 个附件`);
  }
  if (!allowedRoots.length) {
    throw forbidden("relay_attachment_roots_unconfigured", "当前未配置跨机附件允许读取目录，无法发送跨机附件");
  }
  const resolvedRoots = [];
  for (const root of allowedRoots) {
    try {
      const realRoot = nativeRealPath(root);
      if (statSync(realRoot).isDirectory()) resolvedRoots.push(realRoot);
    } catch {}
  }
  if (!resolvedRoots.length) {
    throw forbidden("relay_attachment_roots_unconfigured", "当前配置的跨机附件允许读取目录不可用，无法发送跨机附件");
  }
  const usedNames = new Map();
  const items = [];
  let totalBytes = 0;
  for (let index = 0; index < rawRefs.length; index += 1) {
    const raw = rawRefs[index];
    if (isDisallowedRawAttachmentRef(raw)) {
      throw new CoreError("invalid_input", "跨机附件必须填写允许目录内的本地绝对文件路径");
    }
    let realPath;
    try {
      realPath = nativeRealPath(raw);
    } catch (error) {
      if (error instanceof CoreError) throw error;
      const lexicalResolved = path.resolve(raw);
      if (!resolvedRoots.some(root => isWithinRoot(lexicalResolved, root))) {
        throw forbidden("relay_attachment_path_not_allowed", "跨机附件路径不在允许读取的白名单目录内");
      }
      throw new CoreError("invalid_input", "跨机附件文件不存在或无法读取");
    }
    if (!resolvedRoots.some(root => isWithinRoot(realPath, root))) {
      throw forbidden("relay_attachment_path_not_allowed", "跨机附件路径不在允许读取的白名单目录内");
    }
    if (isSensitivePath(realPath)) {
      throw forbidden("relay_attachment_sensitive_blocked", "跨机附件命中敏感凭据或私有配置保护规则，已禁止外发");
    }
    let info;
    try {
      info = statSync(realPath);
    } catch {
      throw new CoreError("invalid_input", "跨机附件文件不存在或无法读取");
    }
    if (!info.isFile()) throw new CoreError("invalid_input", "跨机附件必须是常规文件");
    if (info.size <= 0) throw new CoreError("invalid_input", "跨机附件不能为空文件");
    if (info.size > maxFileBytes) {
      throw new CoreError("relay_bundle_too_large", `跨机附件超出单文件 ${Math.round(maxFileBytes / (1024 * 1024))} MiB 限制`);
    }
    totalBytes += info.size;
    if (totalBytes > maxTotalBytes) {
      throw new CoreError("relay_bundle_too_large", `跨机附件总大小超出单包 ${Math.round(maxTotalBytes / (1024 * 1024) * 10) / 10} MiB 限制`);
    }
    const baseName = path.basename(realPath);
    if (!validFileName(baseName)) {
      throw new CoreError("invalid_input", "跨机附件文件名包含不支持的字符或系统保留名");
    }
    const lowerName = baseName.toLowerCase();
    const seenCount = (usedNames.get(lowerName) ?? 0) + 1;
    usedNames.set(lowerName, seenCount);
    const uniqueName = makeUniqueAttachmentName(baseName, seenCount);
    const sha256 = computeFileSha256Sync(realPath);
    items.push({ name: uniqueName, filePath: realPath, bytes: info.size, sha256 });
  }
  return items;
}
function appendInboundAttachmentsNotice(body, savedAttachments) {
  if (!savedAttachments.length) return body;
  const notice = [
    "",
    "【跨机附件（已安全落盘）】",
    ...savedAttachments.map(item => `- ${item.index}. ${item.name}（${item.bytes} B，SHA256: ${item.sha256.slice(0, 16)}…）\n  路径：${item.saved_path}`),
  ].join("\n");
  const combined = `${body}${notice}`;
  if (Buffer.byteLength(combined, "utf8") <= MAX_INBOUND_BODY_BYTES) return combined;
  const suffix = `\n…（正文已按上限截断，完整附件路径见下方）${notice}`;
  const budget = Math.max(64, MAX_INBOUND_BODY_BYTES - Buffer.byteLength(suffix, "utf8"));
  const units = Array.from(body);
  let low = 0;
  let high = units.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(units.slice(0, mid).join(""), "utf8") <= budget) low = mid;
    else high = mid - 1;
  }
  return `${units.slice(0, low).join("")}${suffix}`;
}
function readArray(items, convert, max = 64) {
  if (!Array.isArray(items) || items.length > max) throw invalid("跨机授权清单无效");
  return items.map(convert);
}
function modelIdentity(value) {
  assertExactKeys(value, REPLY_SCOPE, "跨机对话地址");
  const identity = normalizeIdentity(value);
  if (!HOSTS.has(identity.host) || identity.conversation_id === "*") throw forbidden();
  relayEnvelope.formatEndpoint(identity);
  return identity;
}
function isCatlinkCallerIdentity(value) {
  return Boolean(value && value.host === "catlink" && value.surface === "bridge"
    && typeof value.conversation_id === "string" && CATLINK_ID_RE.test(value.conversation_id));
}
function catlinkSourceIdentity(value) {
  assertExactKeys(value, REPLY_SCOPE, "跨机CatLink来源地址");
  const identity = normalizeIdentity(value);
  if (!isCatlinkCallerIdentity(identity)) {
    throw forbidden("relay_human_source_not_authorized", "跨机本人消息只允许受控CatLink来源");
  }
  relayEnvelope.formatEndpoint(identity);
  return identity;
}
function isCatlinkHumanOrigin(origin) {
  return Boolean(origin && origin.kind === "human_message" && origin.channel === "catlink"
    && typeof origin.source_ref === "string" && origin.source_ref.length > 0 && origin.source_ref.length <= 256
    && origin.source_ref === origin.source_ref.trim() && !/[\u0000-\u001f\u007f]/.test(origin.source_ref));
}
function targetScope(value, machineId) {
  assertExactKeys(value, ["host", "surface"], "跨机宿主范围");
  if (!HOSTS.has(value.host)) throw invalid("仅能接入本阶段支持的跨机宿主");
  return normalizeHostScope({ ...value, machine_id: machineId });
}
function configuredRoute(value) {
  return { relay_key: requireText(value.relay_key, "中继路线", 256), group_id: requireText(value.group_id, "中继群", 256),
    route_generation: requireInteger(value.route_generation, "中继路线代次", 1) };
}

export function prepareCoreRelay(value, localMachineId) {
  if (value === undefined) return null;
  assertExactKeys(value, ["transport", "peers", "autoPoll", "onError", "limits", "allowedAttachmentRoots"], "跨机接线");
  const machineId = requireText(localMachineId, "本机标识", 128);
  if (!value.transport || typeof value.transport.sendFrame !== "function" || typeof value.transport.poll !== "function" ||
    typeof value.transport.readEvents !== "function") throw invalid("缺少独立跨机传输入口");
  if (value.autoPoll !== undefined && typeof value.autoPoll !== "boolean") throw invalid("跨机轮询配置无效");
  const allowedAttachmentRoots = normalizeAllowedRoots(value.allowedAttachmentRoots);
  const peers = new Map();
  const scopes = [];
  for (const item of readArray(value.peers, item => item, 16)) {
    assertExactKeys(item, ["machine_id", "sender_account", "channel", "relay_key", "group_id", "route_generation", "draining_routes", "outbound_scopes", "inbound_targets",
      "inbound_scopes", "status_targets", "status_hosts", "directory_scopes", "snapshot_permissions", "allow_recipient_lists", "trust_source_identity"], "跨机对端");
    const id = requireText(item.machine_id, "对端机器", 128);
    if (id === machineId || id === "*" || id.includes("\0") || peers.has(id)) throw invalid("跨机对端身份重复或无效");
    const localIdentity = input => {
      const target = modelIdentity(input);
      if (target.machine_id !== machineId) throw invalid("对端读取或投递授权必须落在本机");
      return target;
    };
    const outbound = readArray(item.outbound_scopes ?? [], scope => targetScope(scope, id));
    const inboundScopes = readArray(item.inbound_scopes ?? [], scope => targetScope(scope, machineId));
    const inboundHosts = new Set(inboundScopes.map(scopedHost));
    if (inboundHosts.size !== inboundScopes.length) throw invalid("跨机入站宿主范围重复");
    const activeRoute = configuredRoute(item);
    const draining = readArray(item.draining_routes ?? [], value => {
      assertExactKeys(value, ["relay_key", "group_id", "route_generation"], "原群回执路线");
      return configuredRoute(value);
    }, 8);
    const readableRoutes = new Set([activeRoute, ...draining].map(routeIdentity));
    if (readableRoutes.size !== draining.length + 1) throw invalid("中继原群与现用路线重复");
    const snapshots = new Set();
    for (const pair of readArray(item.snapshot_permissions ?? [], pair => pair)) {
      assertExactKeys(pair, ["caller", "target"], "跨机近期内容授权");
      const caller = modelIdentity(pair.caller);
      const target = localIdentity(pair.target);
      const permission = `${identityKey(caller)}\0${identityKey(target)}`;
      if (caller.machine_id !== id || item.trust_source_identity !== true || snapshots.has(permission)) {
        throw invalid("跨机快照必须明确绑定可信、互不重复的发端与目标对话");
      }
      snapshots.add(permission);
    }
    const incoming = {
      machine_id: id,
      senderAccount: requireText(item.sender_account, "已登记的中继发送账号", 128),
      channel: item.channel === undefined ? undefined : requireText(item.channel, "中继路线名", 128),
      route: activeRoute,
      readableRoutes,
      outbound,
      inbound: new Set(readArray(item.inbound_targets ?? [], localIdentity).map(identityKey)),
      inboundHosts,
      status: new Set(readArray(item.status_targets ?? [], localIdentity).map(identityKey)),
      statusHosts: new Set(readArray(item.status_hosts ?? [], scope => targetScope(scope, machineId)).map(scopedHost)),
      directory: readArray(item.directory_scopes ?? [], scope => targetScope(scope, machineId)),
      snapshots,
      fullList: item.allow_recipient_lists === true,
      sourceVerified: item.trust_source_identity === true,
    };
    peers.set(id, incoming);
    for (const scope of outbound) scopes.push({ ...scope, adapter_id: CORE_RELAY_ADAPTER, capabilities: MODEL_MODES });
  }
  if (!peers.size || new Set(scopes.map(scopedHost)).size !== scopes.length ||
    new Set([...peers.values()].map(peer => peer.senderAccount)).size !== peers.size) throw invalid("跨机投递范围或发送账号重复");
  return { machineId, peers, routes: scopes, transport: value.transport, autoPoll: value.autoPoll !== false, onError: value.onError, limits: value.limits, allowedAttachmentRoots };
}

export function attachCoreRelay(core, configuration, machineProviders, runtimeOptions = {}) {
  const { machineId, peers, transport } = configuration;
  const stateDir = typeof runtimeOptions?.stateDir === "string" && runtimeOptions.stateDir.trim()
    ? path.resolve(runtimeOptions.stateDir)
    : null;
  const effectiveAllowedAttachmentRoots = configuration.allowedAttachmentRoots?.length
    ? configuration.allowedAttachmentRoots
    : normalizeAllowedRoots(runtimeOptions?.allowedAttachmentRoots);
  const journal = core.store.openRelayDispatches();
  journal.recoverInterrupted();
  if (stateDir) {
    const staleOutgoingRoot = path.join(stateDir, "boards", "_relay_outgoing");
    try {
      for (const entry of readdirSync(staleOutgoingRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          rmSync(path.join(staleOutgoingRoot, entry.name), { recursive: true, force: true });
        }
      }
    } catch {}
  }
  let dispatcher;
  let closing;
  const acknowledgements = core.attachRelayAcknowledgements({ onReady: () => dispatcher?.triggerFlush() });
  acknowledgements.reconcileLegacyProcessing();

  function peerFor(machine, route, active = false) {
    const peer = peers.get(machine);
    if (!peer || (route && (active ? routeIdentity(route) !== routeIdentity(peer.route) : !peer.readableRoutes.has(routeIdentity(route))))) {
      throw forbidden("relay_route_not_authorized", "未找到已授权的跨机目标机器或中继路线");
    }
    return peer;
  }
  function verifiedEvent(machine, event) {
    if (event?.sender_verified === false || event?.source_machine !== machine) throw forbidden();
    const peer = peerFor(machine, event);
    if (String(event.sender_id ?? "") !== peer.senderAccount) throw forbidden();
    return peer;
  }
  async function sendDeliveryReceipt(call, receiver, input, options) {
    const key = `ack:${digest({ dedupe: input.dedupe_key, machine: input.target_machine,
      route: [input.reply_relay_key, input.reply_group_id, input.reply_route_generation] }).slice(0, 48)}`;
    const earlier = journal.read(key);
    if (!earlier) journal.stage({ request_id: key, input });
    const record = journal.claim(key);
    if (!record) {
      return earlier?.phase === "relayed" ? { status: "sent_verified", relay_id: earlier.relay_id }
        : { status: "unknown", outcome_unknown: true };
    }
    try {
      const receipt = await call.call(receiver, record.input, options);
      const known = receipt?.status === "sent_verified" && receipt.outcome_unknown !== true;
      journal.update(key, value => ({ ...value, phase: known ? "relayed" : "unknown",
        ...(typeof receipt?.relay_id === "string" ? { relay_id: receipt.relay_id } : {}) }));
      return receipt;
    } catch (error) {
      const mayRetry = isRetryableRateLimitError(error);
      journal.update(key, value => ({ ...value, phase: mayRetry ? "prepared" : "unknown" }));
      throw error;
    }
  }
  function pinReference(input) {
    const quote = input.in_reply_to ?? input.payload_json?.in_reply_to;
    if (input.op !== "message" || !quote) return input;
    const record = input.meta?.request_id && journal.read(input.meta.request_id);
    if (!record || record.reference?.relay_id !== quote || record.to_machine !== input.target_machine) throw forbidden();
    peerFor(record.to_machine, record.route, true);
    return { ...input, reply_relay_key: record.route.relay_key,
      reply_group_id: record.route.group_id, reply_route_generation: record.route.route_generation };
  }
  async function sendTransport(call, target, input, options) {
    const result = await call.call(target, pinReference(input), options);
    return result?.status === "unknown" ? { ...result, outcome_unknown: true } : result;
  }
  const guardedTransport = new Proxy(transport, {
    get(target, method) {
      const call = Reflect.get(target, method, target);
      if (typeof call !== "function") return call;
      if (method === "sendFrame") return (input, options) => input?.op === "delivery_ack"
        ? sendDeliveryReceipt(call, target, input, options) : sendTransport(call, target, input, options);
      if (method === "sendBundle") return (input, options) => sendTransport(call, target, input, options);
      if (method !== "readEvents" && method !== "readBundleEvents") return call.bind(target);
      return async (...args) => {
        const page = await call.apply(target, args);
        if (!Array.isArray(page?.events)) return page;
        const events = page.events.filter(event => {
          try { return Boolean(verifiedEvent(event.source_machine, event)); } catch { return false; }
        }).map(event => ({ ...event, sender_verified: true }));
        return { ...page, events };
      };
    },
  });
  function inboundPrincipal(source, target, origin) {
    const peer = peerFor(source.machine_id);
    const address = normalizeIdentity(target);
    if (!peer.inbound.has(identityKey(address)) && !peer.inboundHosts.has(scopedHost(address))) throw forbidden();
    const isHuman = origin?.kind === "human_message";
    if (isHuman) {
      if (!peer.sourceVerified || !isCatlinkCallerIdentity(source) || !isCatlinkHumanOrigin(origin)) {
        throw forbidden("relay_human_source_not_authorized", "跨机本人消息未通过可信CatLink来源校验");
      }
      return { id: `relay-peer-human:${digest(source).slice(0, 48)}`, identity: source, allowed_targets: target.binding_id ? [target.binding_id] : [],
        allowed_target_scopes: [{ machine_id: machineId, host: address.host, surface: address.surface }], origin_kinds: ["human_message"] };
    }
    if (!HOSTS.has(source.host)) throw forbidden();
    return { id: `relay-peer:${digest(source).slice(0, 48)}`, identity: source, allowed_targets: target.binding_id ? [target.binding_id] : [],
      allowed_target_scopes: [{ machine_id: machineId, host: address.host, surface: address.surface }], origin_kinds: ["agent_message"] };
  }
  function effectiveAttachmentLimits(direction = "outbound") {
    const raw = typeof transport?.getEffectiveLimits === "function" ? transport.getEffectiveLimits() : null;
    const maxFileRaw = direction === "inbound"
      ? (raw?.maxInboundAttachmentBytes ?? raw?.maxAttachmentBytes)
      : raw?.maxAttachmentBytes;
    const maxTotalRaw = direction === "inbound"
      ? (raw?.maxInboundTotalAttachmentBytes ?? raw?.maxTotalAttachmentBytes)
      : raw?.maxTotalAttachmentBytes;
    const maxBytes = Number.isSafeInteger(maxFileRaw) && maxFileRaw > 0
      ? Math.min(maxFileRaw, 1024 * 1024 * 1024)
      : MAX_RELAY_ATTACHMENT_BYTES;
    const maxTotalBytes = Number.isSafeInteger(maxTotalRaw) && maxTotalRaw >= maxBytes
      ? Math.min(maxTotalRaw, 1536 * 1024 * 1024)
      : Math.max(MAX_RELAY_TOTAL_ATTACHMENT_BYTES, maxBytes);
    return { maxBytes, maxTotalBytes };
  }

  function inspectInboundStagedFiles(stagedFiles) {
    if (!Array.isArray(stagedFiles) || stagedFiles.length === 0) return [];
    if (stagedFiles.length > MAX_RELAY_ATTACHMENTS) {
      throw new CoreError("invalid_input", `跨机入站附件数量不能超过 ${MAX_RELAY_ATTACHMENTS}`);
    }
    const { maxBytes: maxInboundBytes, maxTotalBytes: maxInboundTotalBytes } = effectiveAttachmentLimits("inbound");
    const inspected = [];
    let totalBytes = 0;
    for (let index = 0; index < stagedFiles.length; index += 1) {
      const item = stagedFiles[index];
      const rawPath = item?.filePath ?? item?.file_path;
      if (isDisallowedRawAttachmentRef(rawPath)) {
        throw new CoreError("invalid_input", "跨机入站附件缺少有效的本地暂存路径");
      }
      const declaredSha = typeof item?.sha256 === "string" ? item.sha256.trim().toLowerCase() : "";
      if (!HEX64_RE.test(declaredSha)) {
        throw new CoreError("invalid_input", "跨机入站附件缺少合法 SHA256 校验和");
      }
      let linkInfo;
      let realSrc;
      let info;
      try {
        linkInfo = lstatSync(rawPath);
        if (linkInfo.isSymbolicLink()) {
          throw new CoreError("invalid_input", "跨机入站附件暂存文件不允许符号链接");
        }
        realSrc = nativeRealPath(rawPath);
        info = statSync(realSrc);
      } catch (error) {
        if (error instanceof CoreError) throw error;
        throw new CoreError("invalid_input", "跨机入站附件暂存文件不存在或无法读取");
      }
      if (isSensitivePath(realSrc)) {
        throw forbidden("relay_attachment_sensitive_blocked", "跨机入站附件命中敏感路径保护规则");
      }
      if (!info.isFile() || info.size <= 0 || info.size > maxInboundBytes) {
        throw new CoreError("invalid_input", "跨机入站附件文件类型或体积无效");
      }
      totalBytes += info.size;
      if (totalBytes > maxInboundTotalBytes) {
        throw new CoreError("relay_bundle_too_large", "跨机入站附件总大小超出限制");
      }
      const actualSha256 = computeFileSha256Sync(realSrc);
      if (declaredSha !== actualSha256) {
        throw new CoreError("invalid_input", "跨机入站附件 SHA256 校验失败");
      }
      const safeName = sanitizeInboundFileName(item?.name ?? path.basename(realSrc), index);
      inspected.push({ index: index + 1, name: safeName, sourcePath: realSrc, bytes: info.size, sha256: actualSha256 });
    }
    return inspected;
  }

  function cleanupFiles(filePaths) {
    if (!Array.isArray(filePaths)) return;
    const parentDirs = new Set();
    for (const filePath of filePaths) {
      if (typeof filePath !== "string" || !filePath) continue;
      parentDirs.add(path.dirname(filePath));
      try { rmSync(filePath, { force: true }); } catch {}
    }
    for (const dir of parentDirs) {
      try { rmdirSync(dir); } catch {}
    }
  }

  function materializeInboundAttachments(scopeKey, inspected, createdFiles = null) {
    if (!inspected.length) return [];
    const baseRoot = stateDir
      ? path.join(stateDir, "relay-attachments")
      : path.join(tmpdir(), "communication-core-relay-attachments");
    const destDir = path.join(baseRoot, scopeKey);
    mkdirSync(destDir, { recursive: true, mode: 0o700 });
    const saved = [];
    const newlyCreated = [];
    try {
      for (const item of inspected) {
        const targetName = `${String(item.index).padStart(2, "0")}_${item.name}`;
        const destPath = path.join(destDir, targetName);
        let alreadyValid = false;
        let exists = false;
        try {
          const existingStat = statSync(destPath);
          exists = true;
          if (existingStat.isFile() && existingStat.size === item.bytes && computeFileSha256Sync(destPath) === item.sha256) {
            alreadyValid = true;
          }
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
        if (exists && !alreadyValid) {
          throw new CoreError("dedupe_conflict", "跨机入站附件目标路径已存在不同内容的文件，拒绝静默覆盖");
        }
        if (!alreadyValid) {
          const tmpPath = `${destPath}.tmp.${randomUUID().slice(0, 8)}`;
          try {
            copyFileVerifiedSync(item.sourcePath, tmpPath, {
              expectedSha256: item.sha256,
              expectedBytes: item.bytes,
              maxBytes: effectiveAttachmentLimits("inbound").maxBytes,
            });
            renameSync(tmpPath, destPath);
            newlyCreated.push(destPath);
            if (Array.isArray(createdFiles)) createdFiles.push(destPath);
          } catch (error) {
            try { rmSync(tmpPath, { force: true }); } catch {}
            throw error;
          }
        }
        saved.push({
          index: item.index,
          name: item.name,
          bytes: item.bytes,
          sha256: item.sha256,
          saved_path: destPath,
        });
      }
      return saved;
    } catch (error) {
      cleanupFiles(newlyCreated);
      throw error;
    }
  }

  function stageOutgoingFilesForSend(requestId, plannedAttachments) {
    if (!Array.isArray(plannedAttachments) || plannedAttachments.length === 0) {
      return { stageDir: null, attachments: [] };
    }
    const outLimits = effectiveAttachmentLimits("outbound");
    const verified = resolveAllowedRelayAttachments(
      plannedAttachments.map(item => item.filePath),
      effectiveAllowedAttachmentRoots,
      outLimits,
    );
    for (let idx = 0; idx < verified.length; idx += 1) {
      const planned = plannedAttachments[idx];
      if (planned?.sha256 && verified[idx].sha256 !== planned.sha256) {
        throw new CoreError("invalid_input", "跨机附件在发送前发生内容变动，已中止发送");
      }
      if (Number.isSafeInteger(planned?.bytes) && verified[idx].bytes !== planned.bytes) {
        throw new CoreError("invalid_input", "跨机附件在发送前发生大小变动，已中止发送");
      }
    }
    if (!stateDir) {
      return {
        stageDir: null,
        attachments: verified.map((item, idx) => ({
          name: plannedAttachments[idx]?.name ?? item.name,
          filePath: item.filePath,
        })),
      };
    }
    const stageDir = path.join(stateDir, "boards", "_relay_outgoing", safeDirToken(requestId));
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    try {
      const staged = verified.map((item, idx) => {
        const displayName = plannedAttachments[idx]?.name ?? item.name;
        const safeCopyName = `${String(idx + 1).padStart(2, "0")}_${sanitizeInboundFileName(displayName, idx)}`;
        const stagedPath = path.join(stageDir, safeCopyName);
        copyFileVerifiedSync(item.filePath, stagedPath, {
          expectedSha256: plannedAttachments[idx]?.sha256 ?? item.sha256,
          expectedBytes: plannedAttachments[idx]?.bytes ?? item.bytes,
          maxBytes: outLimits.maxBytes,
        });
        return { name: displayName, filePath: stagedPath };
      });
      return { stageDir, attachments: staged };
    } catch (error) {
      try { rmSync(stageDir, { recursive: true, force: true }); } catch {}
      throw error;
    }
  }

  function planInbound(inbound, { createdFiles } = {}) {
    const peer = verifiedEvent(inbound.from_machine, inbound.event);
    const hasHumanMeta = inbound.meta?.origin_kind !== undefined
      || inbound.meta?.origin_channel !== undefined
      || inbound.meta?.origin_source_ref !== undefined;
    let inboundOrigin;
    let source;
    const sourceVerified = peer.sourceVerified && inbound.source_identity_verified === true;
    if (hasHumanMeta) {
      if (!sourceVerified) {
        throw forbidden("relay_human_source_not_authorized", "跨机本人消息未通过可信对端来源认证");
      }
      const candidateOrigin = {
        kind: inbound.meta.origin_kind,
        channel: inbound.meta.origin_channel,
        source_ref: inbound.meta.origin_source_ref,
      };
      if (!isCatlinkHumanOrigin(candidateOrigin)) {
        throw forbidden("relay_human_source_not_authorized", "跨机本人消息只支持受控CatLink渠道");
      }
      source = catlinkSourceIdentity({ machine_id: peer.machine_id, ...relayEnvelope.parseEndpoint(inbound.source) });
      inboundOrigin = Object.freeze(candidateOrigin);
    } else {
      source = modelIdentity({ machine_id: peer.machine_id, ...relayEnvelope.parseEndpoint(inbound.source) });
    }
    const referencedMessage = inbound.meta.reply_origin_message_id;
    let reference = null;
    if (inbound.in_reply_to || referencedMessage !== undefined) {
      if (!peer.sourceVerified || !inbound.in_reply_to || typeof referencedMessage !== "string") {
        throw forbidden("relay_reply_not_authorized", "跨机引用回复未通过可信对端授权校验");
      }
      const original = core.store.getMessage(requireText(referencedMessage, "原本机消息", 256));
      const grouped = original?.relay_request_id && journal.read(original.relay_request_id);
      if (!original || original.target_key !== identityKey(source) || grouped?.phase !== "relayed" ||
        grouped.to_machine !== source.machine_id ||
        !grouped.members?.some(member => member.message_id === original.message_id && member.target_key === original.target_key) ||
        grouped.relay_id !== inbound.in_reply_to || routeIdentity(grouped.route) !== routeIdentity(inbound.event)) {
        throw forbidden("relay_reply_route_mismatch", "跨机引用回复与原消息路线或收发身份不一致");
      }
      reference = { original: original.message_id, originalSender: original.source_key };
    }
    const requestId = requireText(inbound.meta.request_id, "原请求", 128);
    const relayId = requireText(inbound.frame.relay_id, "原中继回执", 256);
    const members = readArray(inbound.meta.origin_members, row => row, 16);
    const byEndpoint = new Map(members.map(item => {
      assertExactKeys(item, ["endpoint", "message_id", "visibility"], "跨机原收件记录");
      return [requireText(item.endpoint, "原收件地址", 512), item];
    }));
    if (members.length !== byEndpoint.size || byEndpoint.size !== inbound.recipients.length || inbound.recipients.length === 0 ||
      new Set(inbound.recipients).size !== inbound.recipients.length) throw forbidden();
    if (inboundOrigin && inbound.recipients.length !== 1) {
      throw forbidden("relay_human_source_not_authorized", "跨机CatLink本人消息仅支持单目标投递");
    }
    const recipients = inbound.recipients.map(endpoint => {
      const member = byEndpoint.get(endpoint);
      if (!member) throw forbidden();
      const address = modelIdentity({ machine_id: machineId, ...relayEnvelope.parseEndpoint(endpoint) });
      const target = core.resolveAddress(inboundPrincipal(source, address, inboundOrigin), address);
      return { target: { ...address, binding_id: target.binding_id, binding_generation: target.binding_generation },
        originMessageId: requireText(member.message_id, "原消息", 256), visibility: member.visibility,
        ...(reference?.originalSender === identityKey(address) ? { inReplyTo: reference.original } : {}) };
    });
    if (reference && !recipients.some(item => item.inReplyTo === reference.original)) throw forbidden();
    const expiresAt = requireText(inbound.meta.expires_at, "原消息有效期", 64);
    if (!Number.isFinite(Date.parse(expiresAt))) {
      throw new CoreError("expired", "原跨机消息已过期");
    }
    const recipientsVisible = !inboundOrigin && peer.fullList ? readArray(inbound.all_recipients, item => {
      const separator = item.indexOf("/");
      if (separator < 1) throw forbidden();
      return modelIdentity({ machine_id: item.slice(0, separator), ...relayEnvelope.parseEndpoint(item.slice(separator + 1)) });
    }, 16) : [];
    if (recipientsVisible.length > 1 && (new Set(recipientsVisible.map(identityKey)).size !== recipientsVisible.length ||
      recipients.some(({ target }) => !recipientsVisible.some(item => identityKey(item) === identityKey(target))))) throw forbidden();
    const inKey = `in:${digest({ source, requestId }).slice(0, 48)}`;
    const initial = journal.read(inKey);
    if (!initial && Date.parse(expiresAt) <= core.nowMs()) throw new CoreError("expired", "原跨机消息已过期");
    const inspectedAttachments = inspectInboundStagedFiles(inbound.staged_files);
    const attachmentDigestItems = inspectedAttachments.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 }));
    const replyRequired = inbound.meta?.reply_required === true;
    const hash = digest({ source, members, recipientsVisible, body: inbound.body, deliveryPolicy: inbound.meta.delivery_policy, expiresAt,
      ...(replyRequired ? { replyRequired: true } : {}),
      ...(inboundOrigin ? { origin: inboundOrigin } : {}),
      ...(attachmentDigestItems.length ? { attachments: attachmentDigestItems } : {}),
      ...(reference ? { reference } : {}) });
    if (initial && (initial.inbound_hash !== hash || initial.relay_id !== relayId)) throw new CoreError("dedupe_conflict", "跨机原请求内容或路线发生变化");
    const attachmentScopeKey = `in_${digest({ from_machine: peer.machine_id, source, requestId, relayId }).slice(0, 32)}`;
    const savedAttachments = materializeInboundAttachments(attachmentScopeKey, inspectedAttachments, createdFiles);
    if (!initial) journal.stage({ request_id: inKey, inbound_hash: hash, relay_id: relayId });
    return { source, recipients, recipientsVisible, requestId, relayId, route: configuredRoute({ ...inbound.event, group_id: String(inbound.event.group_id) }),
      expiresAt, body: appendInboundAttachmentsNotice(inbound.body, savedAttachments),
      deliveryPolicy: inbound.meta.delivery_policy, sourceVerified,
      ...(replyRequired ? { replyRequired: true } : {}),
      ...(inboundOrigin ? { origin: inboundOrigin } : {}) };
  }
  function stageOutgoing(members, allRecipients) {
    const grouped = new Map();
    for (const member of members) {
      const message = core.store.getMessage(member.message_id);
      const delivery = core.store.getDeliveryForMessage(member.message_id);
      if (delivery.target_snapshot.adapter_id !== CORE_RELAY_ADAPTER) continue;
      const envelope = message.envelope;
      const peer = peerFor(envelope.target.machine_id);
      const isCatlinkHuman = isCatlinkCallerIdentity(envelope.caller)
        && isCatlinkHumanOrigin(envelope.origin)
        && message.source_identity_verified === true;
      if (envelope.caller.machine_id !== machineId
        || (envelope.origin.kind !== "agent_message" && !isCatlinkHuman)
        || envelope.origin_receipt_binding) {
        throw new CoreError("unsupported_op", "跨机消息暂只支持代理正文、已认证CatLink本人消息与允许目录附件，原渠道回执绑定请走原渠道");
      }
      if (isCatlinkHuman && (allRecipients?.length ?? 1) > 1) {
        throw new CoreError("unsupported_op", "跨机CatLink本人消息暂不支持多目标群发");
      }
      if ((allRecipients?.length ?? 1) > 1 && !peer.fullList) {
        throw new CoreError("relay_recipient_disclosure_blocked", "原中继路线未允许披露同批收件人");
      }
      const group = grouped.get(peer.machine_id) ?? { members: [], reference: null, attachments: null, humanOrigin: null };
      if (isCatlinkHuman) {
        if (group.members.length > 0 || group.humanOrigin) {
          throw new CoreError("unsupported_op", "跨机CatLink本人消息仅支持单目标独立投递");
        }
        group.humanOrigin = { kind: "human_message", channel: "catlink", source_ref: envelope.origin.source_ref };
      } else if (group.humanOrigin) {
        throw new CoreError("unsupported_op", "跨机CatLink本人消息不能与代理消息混发");
      }
      if (envelope.attachment_refs.length) {
        if (transport.bundleEnabled === false || typeof transport.sendBundle !== "function") {
          throw new CoreError("bundle_transport_unavailable", "纯数据文件包通道未启用，无法发送跨机附件");
        }
        if (group.attachments === null) {
          group.attachments = resolveAllowedRelayAttachments(
            envelope.attachment_refs,
            effectiveAllowedAttachmentRoots,
            effectiveAttachmentLimits("outbound"),
          );
        }
      }
      if (envelope.in_reply_to) {
        const originalRoute = acknowledgements.inboundRoute(envelope.in_reply_to);
        if (!message.source_identity_verified && !peer.sourceVerified) {
          throw forbidden("relay_reply_untrusted_source", "当前共享入口对应的跨机对端未开启可信来源授权，请省略 in_reply_to 直接发送");
        }
        if (!originalRoute || originalRoute.from_machine !== peer.machine_id ||
          originalRoute.target_key !== identityKey(envelope.caller) || group.reference) {
          throw forbidden("relay_reply_route_mismatch", "跨机引用回复只能指向该对端发给当前对话的原入站消息");
        }
        const original = { relay_key: originalRoute.reply_relay_key, group_id: originalRoute.reply_group_id,
          route_generation: originalRoute.reply_route_generation };
        if (routeIdentity(peer.route) !== routeIdentity(original)) {
          throw new CoreError("relay_route_changed", "原信仍按旧中继收确认；这次引用回复只支持当前仍在使用的原路线");
        }
        group.reference = { relay_id: originalRoute.origin_relay_id, message_id: originalRoute.origin_message_id };
      }
      group.members.push({ message_id: member.message_id, delivery_id: delivery.delivery_id, target_key: delivery.target_key,
        endpoint: relayEnvelope.formatEndpoint(envelope.target),
        ...(envelope.message_visibility ? { visibility: envelope.message_visibility } : {}) });
      grouped.set(peer.machine_id, group);
    }
    for (const [machine, { members: group, reference, attachments, humanOrigin }] of grouped) {
      const peer = peerFor(machine);
      const requestId = `req_${randomUUID()}`;
      const recipients = allRecipients ?? group.map(member => normalizeIdentity(core.store.getMessage(member.message_id).envelope.target));
      journal.stage({ request_id: requestId, to_machine: machine, route: peer.route, members: group, all_recipients: recipients, remote: {},
        ...(reference ? { reference } : {}),
        ...(attachments?.length ? { attachments } : {}),
        ...(humanOrigin ? { human_origin: humanOrigin } : {}) });
      for (const member of group) core.store.updateMessage(member.message_id, { relay_request_id: requestId });
    }
  }
  const outcome = (delivery, accepted = false, exhausted) => ({
    outcome: accepted ? "accepted" : "unknown", delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence: { kind: "receipt" },
    ...(!accepted && exhausted === true ? { error: { code: "unknown", cloud_fallback_exhausted: true } } : {}),
  });
  const failedBeforeSendOutcome = (delivery, code, exhausted) => ({
    outcome: "failed_before_send",
    delivery_id: delivery.delivery_id,
    target_key: delivery.target_key,
    error: { code, ...fallbackExhaustionFields(exhausted) },
    evidence: { kind: "receipt", request_sent: false },
  });
  const retryableBusyOutcome = (delivery, code, retryAfterMs, exhausted) => ({
    outcome: "busy",
    delivery_id: delivery.delivery_id,
    target_key: delivery.target_key,
    error: { code, ...fallbackExhaustionFields(exhausted) },
    evidence: { kind: "receipt", request_sent: false, retry_after_ms: retryAfterMs },
  });
  function query({ message, delivery }) {
    const record = message.relay_request_id && journal.read(message.relay_request_id);
    if (record?.remote?.[delivery.target_key]?.delivery_status === "accepted") {
      return outcome(delivery, true);
    }
    if (record?.failed_before_send?.code) {
      return failedBeforeSendOutcome(delivery, record.failed_before_send.code, record.cloud_fallback_exhausted);
    }
    if (record?.phase === "prepared") {
      const remaining = Number.isFinite(record.retry_after_until_ms)
        ? Math.max(1000, Math.min(45000, Math.ceil(record.retry_after_until_ms - core.nowMs())))
        : 1000;
      return retryableBusyOutcome(delivery, record.retry_error_code ?? "busy", remaining, record.cloud_fallback_exhausted);
    }
    return outcome(delivery, false, record?.cloud_fallback_exhausted);
  }
  function estimateDeliveryTimeoutMs({ message, baseTimeoutMs }) {
    if (!message?.relay_request_id || !message.envelope?.attachment_refs?.length) return undefined;
    const attachments = journal.read(message.relay_request_id)?.attachments;
    if (!Array.isArray(attachments) || !attachments.length) return undefined;
    let totalBytes = 0;
    for (const attachment of attachments) {
      if (!Number.isSafeInteger(attachment?.bytes) || attachment.bytes <= 0) return undefined;
      totalBytes += attachment.bytes;
    }
    if (!Number.isSafeInteger(totalBytes)) return undefined;
    return Math.min(600_000, baseTimeoutMs + 60_000 + Math.ceil(totalBytes / (256 * 1024)) * 1000);
  }
  async function deliver(input) {
    const { message, delivery, signal } = input;
    if (!message.relay_request_id || signal?.aborted) return outcome(delivery);
    const beforeClaim = journal.read(message.relay_request_id);
    if (beforeClaim?.phase === "prepared"
      && Number.isFinite(beforeClaim.retry_after_until_ms)
      && core.nowMs() < beforeClaim.retry_after_until_ms) {
      const remaining = Math.max(1000, Math.min(45000, Math.ceil(beforeClaim.retry_after_until_ms - core.nowMs())));
      return retryableBusyOutcome(delivery, beforeClaim.retry_error_code ?? "relay_rate_limited", remaining, beforeClaim.cloud_fallback_exhausted);
    }
    const record = journal.claim(message.relay_request_id);
    if (!record) {
      const latest = journal.read(message.relay_request_id);
      if (latest?.remote?.[delivery.target_key]?.delivery_status === "accepted") {
        return outcome(delivery, true);
      }
      if (latest?.failed_before_send?.code) {
        return failedBeforeSendOutcome(delivery, latest.failed_before_send.code, latest.cloud_fallback_exhausted);
      }
      if (latest?.phase === "submitting" || latest?.phase === "prepared") {
        const remaining = latest.phase === "prepared" && Number.isFinite(latest.retry_after_until_ms)
          ? Math.max(1000, Math.min(45000, Math.ceil(latest.retry_after_until_ms - core.nowMs())))
          : 1000;
        return retryableBusyOutcome(delivery, latest.retry_error_code ?? "busy", remaining, latest.cloud_fallback_exhausted);
      }
      return outcome(delivery, false, latest?.cloud_fallback_exhausted);
    }
    let outgoingStageDir = null;
    try {
      const peer = peerFor(record.to_machine, record.route, true);
      const preparedFiles = stageOutgoingFilesForSend(record.request_id, record.attachments);
      outgoingStageDir = preparedFiles.stageDir;
      const receipt = await dispatcher.dispatchMessage({
        dedupeKey: record.request_id, targetMachine: record.to_machine, channel: peer.channel,
        source: message.envelope.caller, recipients: record.members.map(item => item.endpoint),
        allRecipients: record.all_recipients, body: message.envelope.text, sourceIdentityVerified: message.source_identity_verified === true,
        ...(preparedFiles.attachments.length ? { attachments: preparedFiles.attachments } : {}),
        ...(record.reference ? { inReplyTo: record.reference.relay_id } : {}),
        allowDiscloseRecipients: record.all_recipients.length > 1,
        meta: { request_id: record.request_id, delivery_policy: message.envelope.delivery_policy, expires_at: message.envelope.expires_at,
          ...(message.envelope.reply_required === true ? { reply_required: true } : {}),
          origin_members: record.members.map(({ endpoint, message_id, visibility }) => ({ endpoint, message_id, ...(visibility ? { visibility } : {}) })),
          ...(record.reference ? { reply_origin_message_id: record.reference.message_id } : {}),
          ...(record.human_origin ? {
            origin_kind: record.human_origin.kind,
            origin_channel: record.human_origin.channel,
            origin_source_ref: record.human_origin.source_ref,
          } : {}) },
        signal,
      });
      if (receipt?.stage === "pending_capacity"
        && receipt.outcome_unknown !== true
        && receipt.stages?.relay_accepted?.outcome_unknown !== true) {
        const retryAfterMs = 5000;
        journal.update(record.request_id, current => current.phase === "relayed" ? current : {
          ...current,
          phase: "prepared",
          retry_after_until_ms: core.nowMs() + retryAfterMs,
          retry_error_code: "pending_capacity",
        });
        return retryableBusyOutcome(delivery, "pending_capacity", retryAfterMs);
      }
      const evidence = receipt.transport_result;
      const expected = evidence && routeIdentity(evidence) === routeIdentity(record.route) && receipt.relay_id;
      journal.update(record.request_id, current => ({
        ...current,
        phase: current.phase === "relayed" || (expected && receipt.stages?.relay_accepted?.ok === true &&
          receipt.stages?.relay_accepted?.outcome_unknown !== true) ? "relayed" : "unknown",
        retry_after_until_ms: undefined,
        retry_error_code: undefined,
        cloud_fallback_exhausted: undefined,
        ...(expected && (!current.relay_id || current.relay_id === receipt.relay_id) ? { relay_id: receipt.relay_id } : {}),
      }));
    } catch (error) {
      const exhausted = isCloudFallbackExhausted(error) ? true : undefined;
      if (isRetryableRateLimitError(error)) {
        const rawRetry = Number(error?.details?.retry_after_ms);
        const retryAfterMs = Number.isFinite(rawRetry) && rawRetry > 0
          ? Math.min(45000, Math.max(1000, Math.ceil(rawRetry)))
          : 5000;
        journal.update(record.request_id, current => current.phase === "relayed" ? current : {
          ...current,
          phase: "prepared",
          retry_after_until_ms: core.nowMs() + retryAfterMs,
          retry_error_code: "relay_rate_limited",
          cloud_fallback_exhausted: exhausted,
        });
        return retryableBusyOutcome(delivery, "relay_rate_limited", retryAfterMs, exhausted);
      }
      if (!relayErrorMayHaveSent(error)
        && (error?.code === "pending_capacity" || error?.details?.reason === "pending_capacity")) {
        const retryAfterMs = 5000;
        journal.update(record.request_id, current => current.phase === "relayed" ? current : {
          ...current,
          phase: "prepared",
          retry_after_until_ms: core.nowMs() + retryAfterMs,
          retry_error_code: "pending_capacity",
          cloud_fallback_exhausted: exhausted,
        });
        return retryableBusyOutcome(delivery, "pending_capacity", retryAfterMs, exhausted);
      }
      if (!relayErrorMayHaveSent(error)
        && error?.code === "relay_transport_unconfirmed"
        && error?.details?.request_sent === false) {
        const retryAfterMs = 3000;
        journal.update(record.request_id, current => current.phase === "relayed" ? current : {
          ...current,
          phase: "prepared",
          retry_after_until_ms: core.nowMs() + retryAfterMs,
          retry_error_code: "relay_transport_busy",
          cloud_fallback_exhausted: exhausted,
        });
        return retryableBusyOutcome(delivery, "relay_transport_busy", retryAfterMs, exhausted);
      }
      if (isDefinitePreSendFailureError(error)) {
        const errCode = error.code;
        journal.update(record.request_id, current => current.phase === "relayed"
          ? current
          : { ...current, phase: "unknown", failed_before_send: { code: errCode }, retry_after_until_ms: undefined, retry_error_code: undefined,
            cloud_fallback_exhausted: exhausted });
        for (const member of record.members) {
          if (member.delivery_id === delivery.delivery_id) continue;
          const sibling = core.store.getDelivery(member.delivery_id);
          if (sibling && (sibling.status === "unknown" || sibling.status === "prepared")) {
            core.applyOutcome(member.delivery_id, failedBeforeSendOutcome(sibling, errCode, exhausted), true);
          }
        }
        return failedBeforeSendOutcome(delivery, errCode, exhausted);
      }
      journal.update(record.request_id, current => current.phase === "relayed" ? current : {
        ...current,
        phase: "unknown",
        retry_after_until_ms: undefined,
        retry_error_code: undefined,
        cloud_fallback_exhausted: exhausted,
      });
    } finally {
      if (outgoingStageDir) {
        try { rmSync(outgoingStageDir, { recursive: true, force: true }); } catch {}
      }
    }
    return query(input);
  }
  function deliveryAck(input) {
    verifiedEvent(input.from_machine, input.event);
    const old = typeof input.request_id === "string" && journal.read(input.request_id);
    if (!old || old.failed_before_send || old.to_machine !== input.from_machine || old.phase === "prepared" || routeIdentity(old.route) !== routeIdentity(input.event) ||
      (old.relay_id && old.relay_id !== input.origin_relay_id) || !input.origin_relay_id) return;
    if (!input.ok) {
      const code = ["forbidden", "unsupported_op", "invalid_input", "expired", "dedupe_conflict"].includes(input.error?.code)
        ? input.error.code : "remote_rejected";
      if (!Object.keys(old.remote).length) journal.update(old.request_id, current => ({
        ...current, phase: "relayed", relay_id: input.origin_relay_id, rejection: code,
      }));
      return;
    }
    const local = new Map(old.members.map(row => [row.target_key, row]));
    const statuses = Array.isArray(input.recipient_deliveries) ? input.recipient_deliveries : [];
    if (statuses.length !== local.size || new Set(statuses.map(row => row.target_key)).size !== local.size ||
      statuses.some(row => !local.has(row.target_key) || typeof row.local_message_id !== "string")) return;
    const remote = { ...old.remote };
    for (const row of statuses) {
      const previous = remote[row.target_key];
      if (previous && previous.local_message_id !== row.local_message_id) return;
      remote[row.target_key] = previous?.delivery_status === "accepted" ? previous : {
        local_message_id: requireText(row.local_message_id, "目标机原消息", 256),
        delivery_status: row.delivery_status === "accepted" ? "accepted" : "prepared",
      };
    }
    journal.update(old.request_id, current => ({ ...current, phase: "relayed", relay_id: input.origin_relay_id, remote }));
    for (const [targetKey, member] of local) {
      if (remote[targetKey].delivery_status === "accepted") {
        const delivery = core.store.getDelivery(member.delivery_id);
        if (delivery) core.applyOutcome(member.delivery_id, outcome(delivery, true), true);
      }
    }
  }
  function processingAck(input) {
    verifiedEvent(input.from_machine, input.event);
    if (!input.origin_message_id || !input.origin_relay_id || !input.local_message_id) return;
    const message = core.store.getMessage(input.origin_message_id);
    const group = message?.relay_request_id && journal.read(message.relay_request_id);
    const recipient = group?.members.find(member => member.message_id === input.origin_message_id && member.target_key === message.target_key);
    const priorLocalId = group?.remote?.[message?.target_key]?.local_message_id;
    if (!group || group.failed_before_send || !recipient || group.phase === "prepared" || group.to_machine !== input.from_machine ||
      routeIdentity(group.route) !== routeIdentity(input.event) || input.frame?.source !== recipient.endpoint ||
      (group.relay_id && group.relay_id !== input.origin_relay_id) || (priorLocalId && priorLocalId !== input.local_message_id)) return;
    const localId = requireText(input.local_message_id, "目标机原消息", 256);
    core.store.transaction(() => {
      if (!core.recordRelayedProcessing(message.message_id, { processing: input.processing, sequence: input.ack_seq })) return;
      journal.update(group.request_id, current => ({ ...current, phase: "relayed", relay_id: input.origin_relay_id,
        remote: { ...current.remote, [message.target_key]: { local_message_id: localId, delivery_status: "accepted" } } }));
    });
  }
  async function queryLocalStatus({ scope, target, remotePrincipal }) {
    const peer = peerFor(remotePrincipal.from_machine, remotePrincipal);
    const address = scope === "host" ? normalizeHostScope(target) : modelIdentity(target);
    if (address.machine_id !== machineId || (scope === "host"
      ? !peer.statusHosts.has(scopedHost(address))
      : !peer.status.has(identityKey(address)) && !peer.statusHosts.has(scopedHost(address)))) {
      return core.statusProvider.snapshot(address, "remote_core_relay", "forbidden");
    }
    const status = await core.statusProvider.getStatus(address);
    if (!core.closed && typeof core.buildConsumptionActivity === "function") {
      try {
        const activity = core.buildConsumptionActivity(address, status);
        if (activity) return { ...status, consumption_activity: activity };
      } catch {
        // 消费活跃度观测为增量诊断，异常时保持主状态原样返回
      }
    }
    return status;
  }
  async function queryLocalDirectory({ host, surface, limit, cursor, remotePrincipal }) {
    const peer = peerFor(remotePrincipal.from_machine, remotePrincipal);
    const request = normalizeHostScope({ machine_id: machineId, host, surface: surface ?? "desktop" });
    const principal = { id: `peer-list:${peer.machine_id}`, identity: { ...request, conversation_id: "relay-directory" }, allowed_host_lists: peer.directory };
    const page = await core.hostContentProvider.list(principal, { caller: principal.identity, ...request, scope: "host", limit, cursor });
    return { items: page.conversations, next_cursor: page.next_cursor, cursor_signed: true, partial: page.partial };
  }

  async function queryLocalSnapshot({ target, last_rounds, max_bytes, remotePrincipal, signal }) {
    const peer = peerFor(remotePrincipal.from_machine, remotePrincipal);
    if (!peer.sourceVerified || remotePrincipal.source_identity_verified !== true ||
      String(remotePrincipal.sender_id ?? "") !== peer.senderAccount || !remotePrincipal.source_endpoint) throw forbidden();
    const source = modelIdentity({ machine_id: peer.machine_id, ...relayEnvelope.parseEndpoint(remotePrincipal.source_endpoint) });
    const destination = modelIdentity(target);
    if (destination.machine_id !== machineId ||
      !peer.snapshots.has(`${identityKey(source)}\0${identityKey(destination)}`)) throw forbidden();
    const principal = { id: `peer-snapshot:${digest(source).slice(0, 48)}`, identity: source, allowed_host_snapshots: [destination] };
    return core.hostContentProvider.relaySnapshot(principal, { caller: source, target: destination, last_rounds }, {
      signal, ...(max_bytes === undefined ? {} : { maxBytes: max_bytes }),
    });
  }

  const policies = Object.fromEntries([...peers].map(([id, peer]) => [id, {
    allow_message: peer.inbound.size > 0 || peer.inboundHosts.size > 0, allow_status: peer.status.size > 0 || peer.statusHosts.size > 0,
    allow_directory: peer.directory.length > 0, allow_snapshot: peer.snapshots.size > 0,
    trust_source_identity: peer.sourceVerified,
    allow_file_bundle: true, group_visibility_policy: peer.fullList ? "full" : "none",
  }]));
  dispatcher = new RemoteCoreDispatcher({
    localMachineId: machineId, transport: guardedTransport, ackStore: acknowledgements, frameCodec: relayEnvelope, signDirectoryCursor: false,
    policy: { defaults: { allow_message: false, allow_status: false, allow_directory: false, allow_snapshot: false, allow_file_bundle: false }, peers: policies },
    limits: configuration.limits, onError: configuration.onError,
    localHandlers: { deliverInboundMessage: input => core.ingestRelayMessage(input), applyRemoteDeliveryAck: deliveryAck,
      applyRemoteProcessingAck: processingAck, queryLocalStatus, queryLocalDirectory, queryLocalSnapshot },
  });
  for (const peer of peers.values()) {
    const hosts = [...new Set(peer.outbound.map(scope => scope.host))];
    if (!hosts.length) continue;
    const installed = createRemoteMachineProviders(dispatcher, peer.machine_id, hosts,
      { channel: peer.channel, cursorGeneration: peer.route.route_generation });
    const providerMap = new Map();
    for (const [host, provider] of installed.get(peer.machine_id)) {
      providerMap.set(host, { ...provider, cursorGeneration: peer.route.route_generation,
        getRemoteStatus: (target, { signal }) => dispatcher.queryStatus({
        targetMachine: peer.machine_id, channel: peer.channel, target,
        scope: target.conversation_id === undefined ? "host" : "conversation", signal,
      }),
        async readRecent(target, { lastRounds = 3, signal, principal } = {}) {
          if (principal?.address_book_identity_bound !== true || principal.caller_scope != null ||
            principal.shared_facade_request === true ||
            principal.identity?.machine_id !== machineId || !principal.allowed_host_snapshots?.some(grant =>
              grant.all_conversations !== true && grant.conversation_id && identityKey(grant) === identityKey(target))) {
            throw forbidden("relay_snapshot_not_authorized", "当前连接未获得该跨机对话近期正文的读取授权");
          }
          const reply = await dispatcher.querySnapshot({
            targetMachine: peer.machine_id, channel: peer.channel, target, last_rounds: lastRounds,
            max_bytes: 6000, source: principal.identity, sourceIdentityVerified: true, signal,
          });
          const snapshot = reply?.snapshot;
          if (!snapshot || !Array.isArray(snapshot.rounds) ||
            REPLY_SCOPE.some(field => snapshot[field] !== target[field])) {
            throw new CoreError("host_content_unverified", "远端未返回同一趟具体对话的结构化近期内容");
          }
          return { ...snapshot, partial: snapshot.partial === true || reply.truncated === true || reply.omitted === true };
        } });
    }
    machineProviders.set(peer.machine_id, providerMap);
  }
  const bridge = { adapter: { deliver, query, estimateDeliveryTimeoutMs }, dispatcher, planInbound, inboundPrincipal, stageOutgoing, cleanupFiles,
    observation(message) {
      const record = message?.relay_request_id && journal.read(message.relay_request_id);
      if (!record) return undefined;
      if (record.failed_before_send?.code) {
        return {
          relay_stage: "failed_before_send",
          target_core: "not_sent",
          target_host: "not_sent",
          code: record.failed_before_send.code,
          ...fallbackExhaustionFields(record.cloud_fallback_exhausted),
        };
      }
      const child = record.remote?.[message.target_key];
      return { relay_stage: record.phase === "relayed" ? "accepted" : record.phase === "prepared" ? "pending" : "unknown",
        target_core: child ? "accepted" : record.rejection ? "rejected" : "unknown",
        target_host: child?.delivery_status === "accepted" ? "accepted" : "unknown",
        ...(!child && record.rejection ? { code: record.rejection } : {}),
        ...(!child ? fallbackExhaustionFields(record.cloud_fallback_exhausted) : {}) };
    },
    start() { dispatcher.recoverInterruptedOutbox(); if (configuration.autoPoll) dispatcher.startPolling(); },
    close() {
      closing ??= (async () => {
        try { await dispatcher.close(); }
        finally { await transport.close?.(); }
      })();
      return closing;
    },
  };
  core.remoteRelay = bridge;
  return bridge;
}
