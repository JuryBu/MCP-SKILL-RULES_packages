import { createJsonRequestBodyOwner, measureJsonRequestBody, JSON_REQUEST_WORKSPACE_BYTES } from "./request-body-buffer.mjs";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { normalizeLocalNoticePayload, prepareLocalNoticeHttpBody } from "./local-notice-normalization.mjs";
import { createSseFrameParser, parseSseFrame } from "./sse-frame-parser.mjs";
import { createRequestInspector, RequestInspectionError } from "./request-body-inspector.mjs";
import { collectRequestBody, createRequestBodyOwner, createRequestBufferBudget } from "./request-body-buffer.mjs";
import { prepareRequestBodySource, createSourceHttpRequestBody } from "./request-body-preparation.mjs";
import { createSourceRequestBodyOwner } from "./request-body-source.mjs";
import { createWebSocketCapacityMemory } from "./websocket-capacity-memory.mjs";
import { createRequestObservation } from "./model-observation-hooks.mjs";
import { correlationQuality, hashIdentity } from "./observability-utils.mjs";
import { createStreamRecovery, waitForRetry, waitForRecoveryAction } from "./codex-stream-recovery.mjs";
import { createToolPreparationDeadline } from "./tool-preparation-deadline.mjs";
import { createReasoningProgressTracker, isNativeReasoningProgressEvent } from "./reasoning-progress.mjs";
import { partialResponsesSseProgress } from "./partial-response-progress.mjs";
import { parseToolDeliveryProfile, toolIdentityHash } from "./tool-delivery-profile.mjs";
import { createAdaptiveDeliveryRegistry, deliveryProfileKey } from "./adaptive-delivery.mjs";
import { createRequestProgressTracker, createRequestWaitBudget, mergeRequestProgressState, mergeRequestWaitState, requestUploadAllowanceMs, DEFAULT_UPLOAD_ALLOWANCE_MS_PER_MIB, MAX_UPLOAD_ALLOWANCE_MS } from "./request-wait-budget.mjs";
import { createThreadRecoveryHandoff, recoveryPersistenceDiagnostics } from "./thread-recovery-handoff.mjs";
import { createModelStreamFailureDiagnostics } from "./model-stream-failure-diagnostics.mjs";
import { classifyModelFailure, isGenericTemporaryServerCode } from "./model-failure-policy.mjs";
import { createCompactionResultCheck, evaluateStopOrReconciliationBoundary, genuineCompactionItem,
  isCompactionResultItem, isDirtyModelConnectionFault, isExecutableModelToolItem, isReadOnlyModelToolProgress,
  modelEventCommitsClientOutput, modelResponseEffect,
  requestMayRunExternalEffects } from "./model-stop-boundary.mjs";
import { createModelOperationLedger } from "./model-operation-ledger.mjs";
import { allowsLocalToolHandoff, deliveredClientContinuationItem, sourceInputProof } from "./source-input-proof.mjs";
import { normalizeInputItemMetadataForComparison } from "./model-input-comparison.mjs";
import { attachNativeResponsesBridge } from "./native-responses-ws-bridge.mjs";
import { hasRequestCompactionTrigger, isCompactionProgressEvent } from "./incremental-responses-transport.mjs";
import { createInternalMemoryRequestAuthority, classifyInternalMemoryPrewarmRequest, classifyInternalMemoryRequest, takeInternalMemoryConnectionHeader,
  INTERNAL_MEMORY_CONNECTION_HEADER, internalMemoryClaimRejectionDiagnostics, internalMemoryPayloadSha256FromDocument,
  endUnknownMemoryRequest } from "./internal-memory-request-authority.mjs";
export { classifyInternalMemoryRequest, internalMemoryPayloadSha256 } from "./internal-memory-request-authority.mjs";

const DEFAULT_FIRST_PROGRESS_TIMEOUT_MS = 40_000;
const DEFAULT_PROGRESS_IDLE_TIMEOUT_MS = 40_000;
const DEFAULT_FIRST_LAST_PROGRESS_TIMEOUT_MS = 60_000;
const DEFAULT_REASONING_PROGRESS_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_RAPID_RETRY_MINIMUM_MS = 70_000;
export function nativeRetryDelay({ elapsedMs, attemptNumber, maxConsecutiveAttempts, chainElapsedMs,
  rapidRetryMinimumMs, fastRetryThresholdMs = 8000, fastRetryDelayMs = 30000 }) {
  const fast = Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs <= fastRetryThresholdMs;
  const finalGap = attemptNumber === 5 && maxConsecutiveAttempts >= 6
    ? Math.max(0, rapidRetryMinimumMs - chainElapsedMs) : 0;
  return { delayMs: Math.max(fast ? fastRetryDelayMs : 0, finalGap),
    fast, fastRetryThresholdMs, fastRetryDelayMs, finalGapMs: finalGap };
}
const DEFAULT_RETRY_PROGRESS_IDLE_TIMEOUT_MS = 90_000;
const DEFAULT_COMPACTION_ATTEMPT_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_BUFFERED_REQUEST_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_DECODED_REQUEST_BYTES = 192 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_REQUEST_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_BUFFERED_RESPONSE_BYTES = 64 * 1024 * 1024;
const HTTP_LOCAL_TOOL_STAGING_BYTES = 512 * 1024;
const HTTP_LOCAL_TOOL_STAGING_FRAMES = 2048;
const HTTP_LOCAL_TOOL_STAGING_MS = 15_000;
const HTTP_LOCAL_TOOL_INPUT_DELTAS = new Map([
  ["response.function_call_arguments.delta", "function_call"],
  ["response.custom_tool_call_input.delta", "custom_tool_call"],
  ["response.local_shell_call.delta", "local_shell_call"],
]);
const HTTP_LOCAL_TOOL_ITEM_TYPES = new Set(HTTP_LOCAL_TOOL_INPUT_DELTAS.values());
const HTTP_LOCAL_TOOL_DECLARATIONS = new Set(["function", "custom", "local_shell"]);
const DEFAULT_MAX_CONSECUTIVE_ATTEMPTS = 6;
const MAX_LOCAL_TOOL_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAYS_MS = [0, 0, 0, 0, 0];
const DEFAULT_ATTEMPT_STATE_TTL_MS = 30 * 60_000;
const DEFAULT_UPSTREAM_ORIGIN = "https://chatgpt.com";
const MAX_METADATA_HEADER_BYTES = 64 * 1024;
const COMPACTION_CONTROL_TYPES = new Set(["compaction", "compaction_trigger", "context_compaction", "compaction_summary"]);
const CONTEXT_CONTROL_FUNCTION_NAMES = new Set(["new_context", "functions.new_context"]);
const RETRY_SAFE_REASONING_DELTAS = new Set(["response.reasoning_summary_text.delta", "response.reasoning_text.delta"]);
const IMPLEMENTATION_VERSION = "2026-10-24.1";
const SAFETY_POLICY_NOTICE = "触发栅栏检查，可能是误报，请避免类似内容";
const LEGACY_SAFETY_POLICY_CODES = new Set(["bio_policy", "content_filter", "content_policy_violation"]);
const SAFETY_POLICY_CODES = new Set([...LEGACY_SAFETY_POLICY_CODES, "cyber_policy", "misalignment_policy_violation", "invalid_prompt"]);
const EXPLICIT_PERMANENT_CODES = new Set(["context_length_exceeded"]);
const NETWORK_EXHAUSTED_NOTICE = "\n\n本次模型响应未完成，已有信息已保留，请继续。";
const CAPACITY_EXHAUSTED_NOTICE = "\n\n当前模型暂时满载，已自动尝试六次仍未恢复，请稍后重试或切换模型。";
const USAGE_LIMIT_NOTICE = "\n\n当前账号额度已耗尽，请等待额度恢复、购买额外额度或切换账号。";
const PERMANENT_FAILURE_NOTICE = "\n\n本次模型响应因不可重试错误未完成，已有信息已保留，请继续。";
const QUIET_HTTP_REJECTION_STATUSES = new Set([400, 404, 415, 422]);
const LOCAL_REQUEST_TOO_LARGE_NOTICE = "\n\n本次请求体超过本地中转上限，未发送到上游，已停止重复重试；请减少本轮图片或上下文后继续。";
const INTERRUPTED_AFTER_PROGRESS_NOTICE = "\n\n模型流在已产生内容或工具调用后中断。为避免重复执行，本轮已停止，请重新发送。";
const HOP_BY_HOP_HEADERS = new Set([
  INTERNAL_MEMORY_CONNECTION_HEADER,
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const CAPACITY_CODES = new Set(["server_is_overloaded", "server_overloaded", "model_at_capacity"]);
const USAGE_LIMIT_CODES = new Set([
  "usage_limit_reached",
  "usage_limit_exceeded",
  "quota_exceeded",
  "insufficient_quota",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "usage_not_included",
]);
const TRANSIENT_CODES = new Set([
  "rate_limit_exceeded",
  "server_error",
  "service_unavailable",
  "slow_down",
  "timeout",
  ...CAPACITY_CODES,
]);
const EXPLICIT_PERMANENT_CODE = /(?:auth|unauthori[sz]ed|forbidden|permission|invalid|bad_request|unsupported|not_found)/iu;
const EXPLICIT_PERMANENT_MESSAGE = /(?:invalid (?:request|api key|authorization)|authentication(?: failed)?|unauthori[sz]ed|forbidden|permission denied)/iu;

function integerOption(value, fallback, minimum, maximum, name) {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return number;
}

function headerValue(headers, name) {
  const value = headers?.[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function headerByteLength(headers, name) {
  const value = headerValue(headers, name);
  return value === undefined ? null : Buffer.byteLength(String(value), "utf8");
}

function requestPathForLog(url) {
  try {
    return new URL(url ?? "/", "http://localhost").pathname.slice(0, 256);
  } catch {
    return String(url ?? "").split("?")[0].slice(0, 256) || null;
  }
}

function summarizeRequestHeaders(headers) {
  return {
    accept: String(headerValue(headers, "accept") ?? "").slice(0, 128) || null,
    contentType: String(headerValue(headers, "content-type") ?? "").slice(0, 128) || null,
    connection: String(headerValue(headers, "connection") ?? "").slice(0, 64) || null,
    upgrade: String(headerValue(headers, "upgrade") ?? "").slice(0, 64) || null,
    hasAuthorization: headerByteLength(headers, "authorization") !== null,
    hasCookie: headerByteLength(headers, "cookie") !== null,
    codexTurnMetadataBytes: headerByteLength(headers, "x-codex-turn-metadata"),
    codexTurnStateBytes: headerByteLength(headers, "x-codex-turn-state"),
  };
}

function summarizeUpstreamHeaders(headers) {
  return {
    contentType: String(headerValue(headers, "content-type") ?? "").slice(0, 128) || null,
    codexTurnStateBytes: headerByteLength(headers, "x-codex-turn-state"),
    codexTurnMetadataBytes: headerByteLength(headers, "x-codex-turn-metadata"),
    requestIdBytes: headerByteLength(headers, "x-request-id") ?? headerByteLength(headers, "request-id"),
    cfRayBytes: headerByteLength(headers, "cf-ray"),
  };
}

function parseTurnMetadata(headers) {
  const raw = headerValue(headers, "x-codex-turn-metadata");
  if (typeof raw !== "string" || raw.length === 0 || Buffer.byteLength(raw, "utf8") > MAX_METADATA_HEADER_BYTES) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function classifyCodexModelRequest(request) {
  const metadata = parseTurnMetadata(request?.headers ?? {});
  const pathname = String(request?.url ?? "").split("?")[0].replace(/\/+$/u, "");
  const fallbackKind = request?.method === "POST" && /\/responses(?:\/compact)?$/u.test(pathname)
    ? (pathname.endsWith("/compact") ? "compaction" : "turn")
    : null;
  const requestKind = typeof metadata?.request_kind === "string" ? metadata.request_kind : fallbackKind;
  return {
    requestKind,
    guarded: requestKind === "turn" || requestKind === "compaction",
    threadId: typeof metadata?.thread_id === "string" ? metadata.thread_id : null,
    turnId: typeof metadata?.turn_id === "string" ? metadata.turn_id : null,
  };
}

function compactionTransport(targetUrl, payload, headers) {
  const pathname = targetUrl.pathname.replace(/\/+$/u, "");
  const wantsSse = payload?.stream === true || /text\/event-stream/iu.test(String(headerValue(headers, "accept") ?? ""));
  if (/\/responses\/compact$/iu.test(pathname)) return wantsSse ? "remote_sse" : "remote_unary";
  return wantsSse ? "sampling_sse" : "remote_unary";
}

function successfulUnaryJson(body, observation = null, onCompletedEvent = null) {
  try {
    const value = JSON.parse(body.toString("utf8"));
    observation?.json(value);
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    if (value.error || value.response?.error || value.status !== undefined && value.status !== "completed") return false;
    if (!Array.isArray(value.output)) return false;
    const compactions = value.output.filter(isCompactionResultItem);
    const successful = compactions.length === 1 && genuineCompactionItem(compactions[0]);
    if (successful) onCompletedEvent?.({ type: "response.completed", response: { ...value, status: "completed" } });
    return successful;
  } catch {
    return false;
  }
}

function isToolResponseItem(item) {
  return isExecutableModelToolItem(item);
}

function eventPayloadHasContent(event) {
  if (!event || typeof event !== "object") return false;
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "response.completed") return true;
  if (type === "response.output_item.done") {
    const content = event.item?.content;
    if (Array.isArray(content) && content.some((item) => typeof item?.text === "string" && item.text.length > 0)) return true;
    if (isToolResponseItem(event.item)) {
      return ["arguments", "input", "code", "output"].some(key => typeof event.item[key] === "string" && event.item[key].length > 0);
    }
  }
  if (!type.endsWith(".delta")) return false;
  for (const key of ["delta", "text", "arguments", "input", "code"]) {
    const value = event[key];
    if (typeof value === "string" && value.length > 0) return true;
  }
  return false;
}

function isResponsesProtocolType(type) {
  return type === "[DONE]" || type === "error" || type.startsWith("response.");
}

export function isMeaningfulResponsesSseFrame(frame) {
  const parsed = parseSseFrame(frame);
  return parsed.event ? eventPayloadHasContent(parsed.event) : false;
}

function isToolEvent(event) {
  if (!event || typeof event !== "object") return false;
  if (isToolResponseItem(event.item)) return true;
  const type = typeof event.type === "string" ? event.type : "";
  return /(?:function|custom_tool|local_shell|web_search|file_search|computer|mcp|tool_search|image_generation)_call/iu.test(type);
}

function isExecutableToolDone(event) {
  return event?.type === "response.output_item.done" && isToolResponseItem(event.item);
}

function isIndependentKeepalive(event) {
  if (!event || typeof event !== "object") return false;
  const type = typeof event.type === "string" ? event.type : "";
  return ["response.in_progress", "response.queued", "ping", "keepalive", "keep_alive", "heartbeat", "proxy.keepalive"].includes(type);
}

function eventHasSubstantiveWork(event) {
  if (!event || typeof event !== "object") return false;
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "response.output_text.delta" && typeof event.delta === "string" && event.delta.length > 0) return true;
  return type === "response.output_item.done"
    && Array.isArray(event.item?.content)
    && event.item.content.some((part) => typeof part?.text === "string" && part.text.length > 0);
}

function compactionOutputWasDelivered(event) {
  const item = event?.item;
  const carriesText = value => [value?.text, value?.refusal].some(text => typeof text === "string" && text.length > 0);
  return Boolean(COMPACTION_CONTROL_TYPES.has(item?.type) && (event.type === "response.output_item.done"
    || typeof item.encrypted_content === "string" && item.encrypted_content.length > 0)
    || Array.isArray(event?.response?.output) && event.response.output.length > 0
    || Array.isArray(item?.content) && item.content.some(carriesText)
    || carriesText(event?.part) || ["response.output_text.done", "response.refusal.done"].includes(event?.type) && carriesText(event));
}

function isRetrySafeReasoningProgress(event, completedReasoningProgress) {
  return completedReasoningProgress || (RETRY_SAFE_REASONING_DELTAS.has(event?.type)
    && typeof event.delta === "string" && event.delta.length > 0);
}

function responseFailureDetails(event) {
  const source = event?.response?.error ?? event?.error ?? event;
  const incompleteReason = typeof event?.response?.incomplete_details?.reason === "string" ? event.response.incomplete_details.reason : "";
  const rawCode = typeof source?.code === "string" ? source.code : incompleteReason || (typeof source?.type === "string" ? source.type : "");
  const rawMessage = typeof source?.message === "string" ? source.message : incompleteReason;
  const code = rawCode.trim().toLowerCase();
  const message = rawMessage.replace(/[\r\n]+/gu, " ").trim();
  const parameter = typeof source?.param === "string" && /^[A-Za-z_][\w.[\]-]{0,159}$/u.test(source.param)
    ? source.param : null;
  const safetyPolicy = SAFETY_POLICY_CODES.has(code);
  const explicitPermanent = safetyPolicy || EXPLICIT_PERMANENT_CODES.has(code) || EXPLICIT_PERMANENT_CODE.test(code);
  const knownTransient = TRANSIENT_CODES.has(code) || /^(?:internal_server_error|internal_error|flex_unavailable)$/u.test(code);
  const usageLimit = !explicitPermanent && (USAGE_LIMIT_CODES.has(code)
    || (!knownTransient && !CAPACITY_CODES.has(code)
      && /you(?:'|’)ve hit your usage limit|codex\/settings\/usage|purchase more credits|quota exceeded/iu.test(message)));
  const capacity = !explicitPermanent && !usageLimit && (CAPACITY_CODES.has(code)
    || (!knownTransient && /selected model is at capacity|server overloaded/iu.test(message)));
  const permanent = explicitPermanent || (!knownTransient && !usageLimit && !capacity && EXPLICIT_PERMANENT_MESSAGE.test(message));
  const statusCode = [source?.status, source?.status_code, source?.httpStatus, source?.http_status,
    event?.status, event?.status_code, event?.httpStatus, event?.http_status]
    .map(value => typeof value === "string" && /^\d{3}$/u.test(value) ? Number(value) : value)
    .find(value => Number.isInteger(value) && value >= 400 && value <= 599);
  return {
    code: code || null,
    parameter,
    message: message.slice(0, 512) || null,
    statusCode: Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599 ? statusCode : null,
    safetyPolicy,
    category: safetyPolicy ? "permanent" : usageLimit ? "usage_limit" : capacity ? "capacity" : permanent ? "permanent" : "transient",
  };
}

function responseFailureSignals(event) {
  if (event?.error || event?.response?.error || !event?.response?.incomplete_details?.reason) return event;
  return { ...event, error: { code: event.response.incomplete_details.reason } };
}

function safeFailureIdentity(failure) {
  const details = responseFailureDetails({ error: failure });
  return { code: details.code, parameter: details.parameter };
}

function safetyPolicyNotice(failure) {
  if (LEGACY_SAFETY_POLICY_CODES.has(failure.code)) return SAFETY_POLICY_NOTICE;
  const reasons = {
    cyber_policy: "上游网络安全策略拒绝",
    misalignment_policy_violation: "上游安全策略拒绝",
    invalid_prompt: "上游判定请求输入无效",
  };
  return `${reasons[failure.code]}（${failure.code}），本轮已停止，未继续自动重试。`;
}

function permanentFailureNotice(failure) {
  return failure?.code === "context_length_exceeded"
    ? "\n\n本次请求超过上游上下文长度限制，已停止自动重试，请缩减或压缩上下文后再试。"
    : PERMANENT_FAILURE_NOTICE;
}

function emptyCapacityEnvelope(event) {
  const empty = value => value == null || Array.isArray(value) && value.length === 0;
  return event && typeof event === "object" && !Array.isArray(event)
    && (event.response == null || typeof event.response === "object" && !Array.isArray(event.response))
    && [event, event.response].every(value => !value || empty(value.output) && !value.item && !value.part
      && !value.delta && !value.content && !value.arguments && !value.tool_calls && !value.refusal);
}

function hasOnlyLocalHttpTools(payload) {
  const localTool = tool => HTTP_LOCAL_TOOL_DECLARATIONS.has(tool?.type);
  return payload?.store === false && payload.previous_response_id == null
    && (payload.background === undefined || payload.background === false)
    && (payload.tools === undefined || Array.isArray(payload.tools) && payload.tools.every(tool =>
      localTool(tool) || tool?.type === "namespace" && Array.isArray(tool.tools) && tool.tools.every(localTool)));
}

function httpToolHandoffDeclarations(request) {
  if (!allowsLocalToolHandoff(request) || request.previous_response_id != null) return null;
  const payload = sourceInputProof(request)?.localDescriptor ?? request;
  if (!hasOnlyLocalHttpTools(payload) || !Array.isArray(payload.input) || !payload.input.length
    || payload.conversation != null || payload.prompt != null
    || payload.input.some(item => ["mcp_approval_response", "item_reference"].includes(item?.type))) return null;
  const choice = payload.tool_choice;
  if (choice != null && !["auto", "required"].includes(choice) && !["function", "custom"].includes(choice?.type)) return null;
  const embedded = payload.input.filter(item => item?.type === "additional_tools");
  if (embedded.length && (embedded.length !== 1 || embedded[0].role !== "developer"
    || !Array.isArray(embedded[0].tools) || !embedded[0].tools.length
    || !hasOnlyLocalHttpTools({ store: false, tools: embedded[0].tools }))) return null;
  const declarations = (payload.tools ?? embedded[0]?.tools ?? []).flatMap(tool => tool.type === "namespace"
    ? tool.tools.map(nested => ({ ...nested, namespace: tool.name })) : [tool]);
  if (!declarations.length || declarations.some(tool => !["function", "custom"].includes(tool.type)
    || typeof tool.name !== "string" || !tool.name)) return null;
  return { declarations, embedded: !payload.tools && embedded.length === 1 };
}

function createHttpToolHandoff({ declarations, embedded }, maxBytes, deferTools = false, knownFunctions = null) {
  const items = new Map();
  const ids = new Set();
  const callIds = new Set();
  const delivered = [];
  const buffered = [];
  let valid = true;
  let responseId;
  let pendingBytes = 0;
  let receivedBytes = 0;
  let frameCount = 0;
  let unfinished = 0;
  let sequence = -1;
  let deliveredTools = 0;
  const disable = () => { valid = false; };
  const localTool = item => ["function_call", "custom_tool_call"].includes(item?.type);
  const payloadMatches = item => typeof item.name === "string" && item.name.length > 0 && (declarations.some(tool =>
    tool.type === (item.type === "function_call" ? "function" : "custom")
    && tool.name === item.name && (tool.namespace ?? "") === (item.namespace ?? ""))
    || embedded && item.type === "function_call" && !item.namespace && (!deferTools || knownFunctions?.has(item.name)) && declarations.some(tool =>
      tool.namespace === "functions" && tool.name === "exec" && tool.type === "custom"));
  const validText = part => part?.type === "output_text" && typeof part.text === "string";
  const validItem = (item, done) => {
    if (item?.refusal != null) return false;
    if (item?.type === "message") return item.role === "assistant" && Array.isArray(item.content) && item.content.every(validText);
    if (item?.type === "reasoning") return (item.encrypted_content == null || typeof item.encrypted_content === "string")
      && (item.summary == null || Array.isArray(item.summary)
        && item.summary.every(part => part?.type === "summary_text" && typeof part.text === "string"))
      && (item.content == null || Array.isArray(item.content)
        && item.content.every(part => ["reasoning_text", "text"].includes(part?.type) && typeof part.text === "string"));
    if (!localTool(item) || !payloadMatches(item) || typeof item.call_id !== "string" || !item.call_id
      || item.call_id.length > 256 || item.output != null || item.content != null) return false;
    const input = item.type === "function_call" ? item.arguments : item.input;
    if (!done) return input === undefined || typeof input === "string";
    if (typeof input !== "string") return false;
    if (item.type === "custom_tool_call") return true;
    try {
      const args = JSON.parse(input);
      return args !== null && typeof args === "object" && !Array.isArray(args);
    } catch { return false; }
  };
  return {
    addBytes(bytes) { if (valid) pendingBytes += bytes; },
    observe(event, wire, effect, compactionProgress) {
      if (!valid) return;
      const bytes = Buffer.byteLength(wire);
      pendingBytes -= bytes;
      receivedBytes += bytes;
      if (receivedBytes > maxBytes || ++frameCount > HTTP_LOCAL_TOOL_STAGING_FRAMES || wire.includes("\uFFFD")
        || !/\r?\n\r?\n$/u.test(wire) || effect?.invalidFrame || effect?.opaqueControl || effect?.hostedExecution
        || compactionProgress || isReadOnlyModelToolProgress(event) || event?.error || event?.response?.error
        || event?.refusal != null || /^response\.refusal\./u.test(event?.type ?? "")) return disable();
      if (!event) {
        if (!/^(?::[^\r\n]*\r?\n|\r?\n)+$/u.test(wire)) disable();
        return;
      }
      const wireType = /^event:[ \t]*([^\r\n]+?)[ \t]*\r?$/mu.exec(wire)?.[1];
      if (wireType && wireType !== event.type) return disable();
      if (event.sequence_number !== undefined) {
        if (!Number.isSafeInteger(event.sequence_number) || event.sequence_number <= sequence
          || event.sequence_number === Number.MAX_SAFE_INTEGER) return disable();
        sequence = event.sequence_number;
      }
      const { type, item, output_index: index } = event;
      const eventResponseId = event.response?.id ?? event.response_id;
      if (type === "response.created" || isIndependentKeepalive(event)) {
        if (!emptyCapacityEnvelope(event) || event.response?.incomplete_details != null
          || event.response?.status != null && !["queued", "in_progress"].includes(event.response.status)) return disable();
        if (type === "response.created") {
          if (responseId || typeof event.response?.id !== "string" || !event.response.id
            || event.response.id.length > 256) return disable();
          responseId = event.response.id;
        }
        if (eventResponseId != null && eventResponseId !== responseId) disable();
        return;
      }
      if (!responseId || eventResponseId != null && eventResponseId !== responseId
        || event.response != null || event.output != null || event.tool_calls != null
        || !Number.isSafeInteger(index) || index < 0 || index > 65535) return disable();
      const bound = items.get(index);
      const done = type === "response.output_item.done";
      if (done || type === "response.output_item.added") {
        if (!validItem(item, done) || event.part != null || event.delta != null || event.content != null
          || typeof item.id !== "string" || !item.id || item.id.length > 256
          || event.item_id !== undefined && event.item_id !== item.id
          || (done ? item.status !== undefined && item.status !== "completed"
            : item.status !== undefined && !["queued", "in_progress"].includes(item.status))
          || bound && (!done || bound.done || bound.id !== item.id || bound.type !== item.type
            || bound.callId !== item.call_id || bound.name !== item.name || bound.namespace !== item.namespace)
          || !bound && (ids.has(item.id) || item.call_id !== undefined && callIds.has(item.call_id))) return disable();
        const toolInput = item.type === "function_call" ? item.arguments : item.type === "custom_tool_call" ? item.input : undefined;
        if (done && bound && toolInput !== undefined && (bound.finalInput !== undefined && toolInput !== bound.finalInput
          || !toolInput.startsWith(bound.inputParts.join("")))) return disable();
        if (!bound) {
          ids.add(item.id);
          if (item.call_id !== undefined) callIds.add(item.call_id);
          items.set(index, { id: item.id, type: item.type, callId: item.call_id, name: item.name,
            namespace: item.namespace, done, inputParts: toolInput ? [toolInput] : [] });
          if (!done) unfinished += 1;
        } else {
          bound.done = true;
          unfinished -= 1;
        }
        if (deferTools && done && localTool(item)) {
          if (item.status !== "completed") return disable();
          buffered.push({ index, item });
        }
        return;
      }
      if (!bound || bound.done || event.item_id !== bound.id || item != null) return disable();
      if (bound.type === "reasoning" && isNativeReasoningProgressEvent(event)) return;
      if (bound.type === "message" && (/^response\.output_text\.(?:delta|done|annotation\.added)$/u.test(type)
        || ["response.content_part.added", "response.content_part.done"].includes(type) && validText(event.part))) return;
      if (bound.type === "function_call" && /^response\.function_call_arguments\.(?:delta|done)$/u.test(type)
        || bound.type === "custom_tool_call" && /^response\.custom_tool_call_input\.(?:delta|done)$/u.test(type)) {
        if (event.call_id !== undefined && event.call_id !== bound.callId || event.name !== undefined && event.name !== bound.name
          || bound.finalInput !== undefined) return disable();
        if (type.endsWith(".delta") && typeof event.delta === "string") {
          bound.inputParts.push(event.delta);
          return;
        }
        const input = bound.type === "function_call" ? event.arguments : event.input;
        if (type.endsWith(".done") && typeof input === "string" && input.startsWith(bound.inputParts.join(""))) {
          bound.finalInput = input;
          return;
        }
      }
      disable();
    },
    canPublish(event) {
      return !deferTools && valid && !!responseId && localTool(event.item) && (!unfinished
        || [...items.values()].every(item => item.done || localTool(item)));
    },
    published() { return valid && deliveredTools ? { items: delivered, responseId } : null; },
    canHold(event) {
      if (deferTools || !valid || !responseId || !unfinished || !delivered.some(item => item.type === "message" || localTool(item))) return false;
      const bound = items.get(event?.output_index);
      return bound && !bound.done && localTool(bound)
        && (event.type === "response.output_item.added"
          || /^response\.(?:function_call_arguments|custom_tool_call_input)\.(?:delta|done)$/u.test(event.type));
    },
    markDelivered(event, recorded) {
      if (!valid || event?.type !== "response.output_item.done") return;
      if (localTool(event.item)) {
        if (recorded !== true) return disable();
        deliveredTools += 1;
      }
      delivered.push(event.item);
    },
    bufferedReceipt() {
      if (!deferTools || !valid || !responseId || pendingBytes !== 0 || unfinished || !buffered.length || deliveredTools
        || delivered.length + buffered.length !== items.size) return null;
      return { responseId, preceding: delivered.map(item => item.id), buffered };
    },
    receipt(hidden) {
      if (!valid || !responseId || pendingBytes !== 0 || delivered.length + unfinished !== items.size
        || !deliveredTools && (!unfinished || !delivered.some(item => item.type === "message"))
        || unfinished !== hidden.size || [...hidden].some(index => !localTool(items.get(index)) || items.get(index).done)) return null;
      return { items: delivered, responseId, terminalSequence: sequence + 1, textOnly: deliveredTools === 0 };
    },
  };
}

function createHttpLocalToolStaging(maxBytes) {
  const items = new Map();
  const ids = new Set();
  const callIds = new Set();
  let open = true;
  let stagedTool = false;
  let deadline = Infinity;
  let unframedBytes = 0;
  let lastSequence = -1;
  function bindItem(event) {
    const { item, output_index: outputIndex } = event;
    if (!Number.isSafeInteger(outputIndex) || outputIndex < 0 || outputIndex > 65535
      || typeof item?.id !== "string" || !item.id || item.id.length > 256
      || event.item_id !== undefined && event.item_id !== item.id
      || items.has(outputIndex) || ids.has(item.id)
      || item.call_id !== undefined && (typeof item.call_id !== "string" || !item.call_id
        || item.call_id.length > 256 || callIds.has(item.call_id))) return false;
    items.set(outputIndex, { id: item.id, type: item.type, callId: item.call_id });
    ids.add(item.id);
    if (item.call_id !== undefined) callIds.add(item.call_id);
    return true;
  }
  return {
    get open() { return open; },
    get stagedTool() { return stagedTool; },
    addBytes(bytes) { if (open) unframedBytes += bytes; },
    observe(event, wire, { effect, compactionProgress, responseId, bufferedBytes, bufferedFrames, now }) {
      if (!open) return false;
      const wireBytes = Buffer.byteLength(wire);
      unframedBytes -= wireBytes;
      const close = () => { open = false; return false; };
      if (now >= deadline || bufferedBytes + wireBytes > maxBytes || bufferedFrames >= HTTP_LOCAL_TOOL_STAGING_FRAMES
        || effect?.invalidFrame || effect?.opaqueControl || effect?.hostedExecution || compactionProgress
        || isReadOnlyModelToolProgress(event) || modelEventCommitsClientOutput(event)) return close();
      if (!event) return /^(?:(?:[ \t]*|:[^\r\n]*)\r?\n)*[ \t]*$/u.test(wire) ? false : close();
      if (event.sequence_number !== undefined) {
        if (!Number.isSafeInteger(event.sequence_number) || event.sequence_number <= lastSequence) return close();
        lastSequence = event.sequence_number;
      }
      const { item, type } = event;
      if (type === "response.created" || isIndependentKeepalive(event)) {
        if (type === "response.created" && (responseId || typeof event.response?.id !== "string" || !event.response.id)) return close();
        if (!emptyCapacityEnvelope(event) || event.error || event.response?.error) return close();
        return false;
      }
      if (!responseId || event.error || event.response || event.output != null || event.tool_calls != null) return close();
      if (isNativeReasoningProgressEvent(event)) {
        if (type === "response.output_item.added" && !bindItem(event)) return close();
        const bound = items.get(event.output_index);
        if (type === "response.output_item.done" && (bound?.id !== item.id || bound.type !== "reasoning")
          || bound && (bound.type !== "reasoning" || event.item_id !== undefined && event.item_id !== bound.id)) return close();
        return false;
      }
      const inputType = HTTP_LOCAL_TOOL_INPUT_DELTAS.get(type);
      if (event.part != null || event.content != null || event.refusal != null || event.text != null
        || event.audio != null || event.transcript != null) return close();
      if (type === "response.output_item.added" && HTTP_LOCAL_TOOL_ITEM_TYPES.has(item?.type)) {
        if (event.delta != null || item.content != null || item.output != null
          || item.status !== undefined && !["queued", "in_progress"].includes(item.status) || !bindItem(event)) return close();
      } else if (inputType) {
        const bound = items.get(event.output_index);
        if (bound?.type !== inputType || event.item_id !== bound.id || item != null
          || event.call_id !== undefined && event.call_id !== bound.callId || typeof event.delta !== "string") return close();
      } else return close();
      stagedTool = true;
      if (deadline === Infinity) deadline = now + HTTP_LOCAL_TOOL_STAGING_MS;
      return true;
    },
    canDiscard(now) { return open && stagedTool && unframedBytes === 0 && now < deadline; },
  };
}

function responseFailureDetailsFromBody(body, observation = null, keepHttpWrapperType = false) {
  const text = body.toString("utf8").replace(/[\r\n]+/gu, " ").trim();
  if (!text) return { code: null, message: null, category: "transient" };
  try {
    const parsed = JSON.parse(text);
    observation?.json(parsed);
    const error = parsed?.error ?? parsed?.response?.error ?? parsed;
    const failure = responseFailureDetails({ error });
    if (failure.category === "capacity" || failure.code === "invalid_request_error") {
      failure.emptyCapacityEnvelope = emptyCapacityEnvelope(parsed);
    }
    if (keepHttpWrapperType && isGenericTemporaryServerCode(failure.code)
      && typeof error?.type === "string" && error.type.length <= 80) {
      const httpWrapperType = error.type.trim().toLowerCase();
      if (/^[a-z0-9_]+$/u.test(httpWrapperType)) return { ...failure, httpWrapperType };
    }
    return failure;
  } catch {
    return responseFailureDetails({ error: { message: text } });
  }
}

function retryableStatus(statusCode) {
  return statusCode === 408 || statusCode === 409 || statusCode === 425 || statusCode === 429 || statusCode >= 500;
}

function sanitizeForwardHeaders(headers, targetHost, bodyLength = null) {
  const result = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const normalized = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(normalized) || normalized === "host" || normalized === "content-length") continue;
    if (value !== undefined) result[normalized] = value;
  }
  result.host = targetHost;
  if (bodyLength !== null) result["content-length"] = String(bodyLength);
  return result;
}

function sanitizeResponseHeaders(headers) {
  const result = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const normalized = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(normalized) || normalized === "content-length") continue;
    if (value !== undefined) result[normalized] = value;
  }
  return result;
}

function writeHeadOnce(response, statusCode, statusMessage, headers) {
  if (response.headersSent || response.destroyed) return false;
  response.writeHead(statusCode, statusMessage, sanitizeResponseHeaders(headers));
  return true;
}

function ensureSseHead(response, upstreamHeaders = {}) {
  return writeHeadOnce(response, 200, "OK", {
    ...upstreamHeaders,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
  });
}

function requestClient(url) {
  if (url.protocol === "https:") return https;
  if (url.protocol === "http:") return http;
  throw new Error(`Unsupported upstream protocol: ${url.protocol}`);
}

function nativeHttpBodyBytes(value) {
  if (value === null) return 4;
  if (typeof value === "string") {
    let bytes = 2 + Buffer.byteLength(value);
    for (const match of value.matchAll(/["\\\u0000-\u001f\ud800-\udfff]/g)) {
      const code = value.charCodeAt(match.index);
      if (code >= 0xd800 && code <= 0xdfff) {
        if (code <= 0xdbff && value.charCodeAt(match.index + 1) >= 0xdc00 && value.charCodeAt(match.index + 1) <= 0xdfff
          || code >= 0xdc00 && value.charCodeAt(match.index - 1) >= 0xd800 && value.charCodeAt(match.index - 1) <= 0xdbff) continue;
        bytes += 3;
      } else bytes += code < 32 && ![8, 9, 10, 12, 13].includes(code) ? 5 : 1;
    }
    return bytes;
  }
  if (Array.isArray(value)) return 2 + Math.max(0, value.length - 1) + value.reduce((bytes, item) => bytes + nativeHttpBodyBytes(item), 0);
  if (typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    return 2 + Math.max(0, entries.length - 1) + entries.reduce((bytes, [name, item]) => bytes + nativeHttpBodyBytes(name) + 1 + nativeHttpBodyBytes(item), 0);
  }
  return Buffer.byteLength(JSON.stringify(value));
}

function collectResponseBody(response, maximumBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    response.on("data", (chunk) => {
      length += chunk.length;
      if (length > maximumBytes) {
        reject(Object.assign(new Error("upstream response exceeded proxy buffer limit"), { code: "RESPONSE_LIMIT_EXCEEDED" }));
        response.destroy();
        return;
      }
      chunks.push(chunk);
    });
    response.once("end", () => resolve(Buffer.concat(chunks, length)));
    response.once("error", reject);
  });
}

function sseFrame(event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function attemptKey(identity) {
  if (!identity.threadId || !identity.turnId || !identity.requestKind) return null;
  return `${identity.threadId}\u0000${identity.turnId}\u0000${identity.requestKind}`;
}

function steerClaimInput(payload) {
  const source = sourceInputProof(payload);
  if (source) return source.claim();
  if (!Array.isArray(payload?.input)) return null;
  const hashes = payload.input.map(item => {
    const comparable = normalizeInputItemMetadataForComparison(item);
    const canonical = JSON.stringify(comparable, (_key, value) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
    return crypto.createHash("sha256").update(canonical).digest("hex");
  });
  return { hashes, users: payload.input.map(item => item?.role === "user" && [undefined, "message"].includes(item.type)), model: payload.model };
}

function extendsSteerClaim(previous, incoming) {
  if (incoming?.sourceProof) return incoming.sourceProof.extendsClaim(previous);
  if (previous?.sourceProof) return previous.sourceProof.isPrefixOfClaim(incoming);
  return previous && incoming && previous.model === incoming.model && incoming.hashes.length > previous.hashes.length
    && previous.hashes.every((hash, index) => incoming.hashes[index] === hash)
    && incoming.users.slice(previous.hashes.length).some(Boolean);
}

function forwardPassthrough(request, response, targetUrl, onEvent, body, bodyLength = null) {
  const client = requestClient(targetUrl);
  const upstream = client.request(targetUrl, { method: request.method, headers: sanitizeForwardHeaders(request.headers, targetUrl.host, bodyLength) });
  upstream.once("response", (upstreamResponse) => {
    writeHeadOnce(response, upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, upstreamResponse.headers);
    upstreamResponse.on("error", (error) => response.destroy(error));
    upstreamResponse.pipe(response);
  });
  upstream.once("error", (error) => {
    onEvent({ type: "passthrough_error", code: error.code ?? "UPSTREAM_ERROR" });
    if (!response.headersSent && !response.destroyed) {
      response.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: { type: "upstream_unavailable", message: "Local model stream proxy could not reach upstream." } }));
    } else {
      response.destroy(error);
    }
  });
  request.once("aborted", () => upstream.destroy());
  response.once("close", () => upstream.destroy());
  if (body) upstream.end(body);
  else request.pipe(upstream);
}

function isToolInputProgressType(type) {
  return /^response\.(?:function_call_arguments|custom_tool_call_input|local_shell_call)\.delta$/u.test(type ?? "");
}

function directHttpConnected(targetUrl, diagnostics) {
  return diagnostics.responseStarted || diagnostics.reusedSocket
    || (targetUrl.protocol === "https:" ? diagnostics.tlsObserved : diagnostics.connectionObserved);
}

function directHttpReconciliationRequired(outcome, policy, connected, transmission,
  { requestEffectsPossible = true, visibleOutput, executableToolDelivered, hostedExecution } = {}) {
  return evaluateStopOrReconciliationBoundary({
    completed: outcome.kind === "completed",
    visibleOutput,
    executableToolDelivered,
    hostedExecution,
    possibleExternalEffects: connected && requestEffectsPossible,
    acceptance: policy.acceptance,
    transmission,
  }).requiresReconciliation;
}

function executeTurnAttempt(options) {
  const {
    requestBody,
    downstream,
    headers,
    method,
    targetUrl,
    firstProgressTimeoutMs,
    progressIdleTimeoutMs,
    reasoningProgressIdleTimeoutMs = progressIdleTimeoutMs,
    toolInputProgressIdleTimeoutMs = progressIdleTimeoutMs,
    compactionAttemptTimeoutMs,
    toolPreparationGraceMs,
    bufferedToolIdentityHashes,
    bufferedToolPreparationGraceMs,
    contextHint,
    adaptiveRegistry,
    adaptiveKey,
    adaptiveWaitLimitMs,
    consecutiveWaitLimitMs = adaptiveWaitLimitMs,
    priorWaitState,
    uploadAllowanceMs = 0,
    uploadAllowanceMsPerMiB = 1000,
    maxUploadAllowanceMs = 128_000,
    compactionRequest = false,
    upstreamIdleTimeoutMs,
    adaptiveStreamMinSpanMs,
    maxBufferedResponseBytes,
    onEvent,
    requestState,
    observation,
    nativeAttempt,
    upstreamClient,
  } = options;
  return new Promise((resolve, reject) => {
    const client = upstreamClient ?? requestClient(targetUrl);
    const startedAt = Date.now();
    requestState.terminalFailureEvent = null;
    const waitBudget = compactionRequest ? null : createRequestWaitBudget({ startedAt, uploadAllowanceMs,
      waitLimitMs: Math.min(consecutiveWaitLimitMs, adaptiveWaitLimitMs), previous: priorWaitState });
    const progressTracker = createRequestProgressTracker(priorWaitState?.progressIdentityState, `attempt-${nativeAttempt ?? startedAt}`);
    const adaptive = compactionRequest ? null : adaptiveRegistry?.begin({ key: adaptiveKey, startedAt, firstProgressTimeoutMs,
      waitLimitMs: adaptiveWaitLimitMs, waitBudget, uploadAllowanceMs, upstreamIdleTimeoutMs,
      streamMinSpanMs: adaptiveStreamMinSpanMs, onEvent });
    let upstreamResponse = null;
    let settled = false;
    let timer = null;
    let drainTimer = null;
    let waitingForDrain = false;
    let completionPending = false;
    let parser = null;
    let upstreamEnded = false;
    let finishUpstreamResponse = null;
    let sawCompleted = false;
    let sawContent = false;
    let sawReplayUnsafeContent = false;
    let sawTool = false;
    let sawLocalTool = false;
    let sawSubstantiveWork = false;
    let sawExecutableToolDone = false;
    let sawCompaction = compactionRequest;
    const compactionResult = compactionRequest ? createCompactionResultCheck() : null;
    let establishedResponseId;
    let visibleOutputWritten = false;
    let stagedStart = [];
    let stagedStartBytes = 0;
    let localToolStaging = null;
    let httpToolHandoff = null;
    const withheld = [];
    const hiddenTools = new Set();
    let handoffToolPublished = false;
    let emptyCapacityPrelude = options.coordinatedCapacityRetry === true;
    let sawHostedTool = false;
    let sawNonLocalSideEffect = false;
    const toolItemTypes = new Set();
    const toolNames = new Set();
    let terminalFailure = null;
    let upstreamFailure = null;
    let localRejection = false;
    let previousFailure;
    let heldAfterTool = [];
    let heldBytes = 0;
    let holdingToolDone = false;
    let deliveredExecutableToolDone = false;
    let upstreamHeaders = {};
    let frames = 0;
    let sawResponsesProtocol = false;
    let rawBodyBeforeProtocol = [];
    let rawBodyBeforeProtocolBytes = 0;
    let advertisedResponsesSse = false;
    let firstFrameAt = null;
    let lastFrameAt = null;
    let lastProgressAt = null;
    let lastFrameType = null;
    let lastProgressType = null;
    let lastToolType = null;
    let currentChunkAt = null;
    let customToolInputStartedAt = null;
    let customToolInputProgressCount = 0;
    const preparation = createToolPreparationDeadline(toolPreparationGraceMs, { bufferedToolIdentityHashes, bufferedToolPreparationGraceMs });
    const observeReasoningProgress = createReasoningProgressTracker();
    const completedReasoningIds = new Set();
    let normalDeadline = startedAt + uploadAllowanceMs + firstProgressTimeoutMs;
    let normalReason = "FIRST_PROGRESS_TIMEOUT";
    const failureDiagnostics = createModelStreamFailureDiagnostics();
    let diagnosticSocket = null;
    let modelResponseStarted = false;
    let deliveredResponseCreated = false;
    let deliveredCompactionOutput = false;
    let upstreamStatusCode;
    let explicitAcceptance;
    let requestTransmissionState = "not_started";
    const noteConnection = () => failureDiagnostics.connected();
    const noteTlsConnection = () => failureDiagnostics.connected(true);

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      observation?.ended(outcome.kind);
      clearTimeout(timer);
      clearTimeout(drainTimer);
      downstream.off("drain", resumeAfterDrain);
      downstream.off("finish", onDownstreamFinished);
      downstream.off("error", cancelDownstream);
      parser?.dispose();
      stagedStart = [];
      stagedStartBytes = 0;
      heldAfterTool = [];
      heldBytes = 0;
      rawBodyBeforeProtocol = [];
      rawBodyBeforeProtocolBytes = 0;
      diagnosticSocket?.removeListener("connect", noteConnection);
      diagnosticSocket?.removeListener("secureConnect", noteTlsConnection);
      if (outcome.kind === "completed") adaptive?.complete(Date.now(), !sawCompaction);
      requestState.currentAbort = null;
      requestState.onPreparationProgress = null;
      requestState.onPacketSending = null;
      requestState.onUploadProgress = null;
      if (!upstream.writableFinished) upstream.destroy();
      upstreamResponse?.destroy();
      if (outcome.pendingAdmissionError) return reject(outcome.pendingAdmissionError);
      const phase = holdingToolDone ? "tool_completion_barrier" : sawLocalTool ? "tool_parameters"
        : contextHint?.contextPreparationHint === true ? "context_preparation_hint" : sawSubstantiveWork ? "ordinary_generation" : "unknown";
      const endCause = outcome.origin ?? (outcome.reason === "DOWNSTREAM_CANCELLED" ? "downstream_cancel_user_origin_unknown"
        : /^HTTP_/u.test(outcome.reason ?? "") ? "upstream_http"
        : terminalFailure ? "upstream_error" : outcome.kind === "completed" ? "upstream_completed" : "unknown");
      const diagnostics = failureDiagnostics.snapshot({ frames, progressObserved: lastProgressAt !== null });
       const directHttp = !upstreamClient && upstream.transport !== "websocket";
       const httpConnected = directHttp && directHttpConnected(targetUrl, diagnostics);
       const definitelyNotSent = directHttp ? !httpConnected : !diagnostics.connectionObserved && !diagnostics.requestFinished
         && !diagnostics.responseStarted && upstream.transport !== "websocket";
      const rawAcceptance = upstream.operationAcceptance ?? explicitAcceptance;
      const acceptance = localRejection ? false : rawAcceptance === "accepted" ? true
        : ["rejected", "not_sent"].includes(rawAcceptance) ? false : rawAcceptance;
       const transmission = localRejection || directHttp && definitelyNotSent ? "not_sent"
        : upstream.requestTransmissionState ?? (definitelyNotSent ? "not_started" : requestTransmissionState);
      const failurePolicy = classifyModelFailure({
        source: terminalFailure ? "sse" : upstream.terminalEvidence ? "transport" : upstreamStatusCode >= 400 ? "http"
          : outcome.origin === "upstream_transport" ? "transport" : "local",
        statusCode: upstreamStatusCode,
        code: outcome.failure?.code ?? outcome.reason,
        message: localRejection ? undefined : upstreamFailure ?? (outcome.failure?.httpWrapperType
          ? { type: outcome.failure.httpWrapperType, message: outcome.failure.message } : outcome.failure?.message),
        requestAccepted: acceptance,
        requestTransmissionState: transmission,
        responseStarted: !localRejection && modelResponseStarted,
        terminalOutcome: localRejection ? undefined : upstream.terminalOutcome,
        terminalEvidence: localRejection ? undefined : upstream.terminalEvidence,
         progressObserved: options.deferEmptyResponseStart
           ? visibleOutputWritten || deliveredExecutableToolDone || sawNonLocalSideEffect : lastProgressAt !== null,
        toolDelivered: deliveredExecutableToolDone,
        cancelled: outcome.kind === "cancelled",
      });
      const policy = outcome.reason === "COMPACTION_CONTROL_TIMEOUT" || outcome.reason === "ADAPTIVE_WAIT_LIMIT"
        ? { ...failurePolicy, retryable: false }
        : outcome.reason === "ADAPTIVE_UPSTREAM_IDLE_TIMEOUT"
          ? { ...failurePolicy, category: "temporary", retryable: true }
          : failurePolicy;
       const directHttpDeliveryUnresolved = !upstreamClient && !localRejection
         && directHttpReconciliationRequired(outcome, policy, httpConnected, transmission, {
           requestEffectsPossible: options.requestEffectsPossible,
           visibleOutput: visibleOutputWritten && outcome.kind !== "cancelled",
           executableToolDelivered: deliveredExecutableToolDone,
           hostedExecution: sawNonLocalSideEffect,
         });
       const stagedLocalToolReset = localToolStaging?.canDiscard(Date.now()) === true
         && directHttp && advertisedResponsesSse && outcome.kind === "retryable_failure"
         && outcome.origin === "upstream_transport" && outcome.reason === "ECONNRESET"
         && !requestState.cancelled && !downstream.destroyed && !downstream.writableEnded
         && !waitingForDrain && !deliveredResponseCreated && !visibleOutputWritten && !sawExecutableToolDone
         && !sawCompaction && !sawNonLocalSideEffect && !directHttpDeliveryUnresolved
         && policy.acceptance === "accepted" && policy.category === "temporary" && policy.retryable;
      const cleanToolDisconnect = httpToolHandoff && directHttp && advertisedResponsesSse && upstreamStatusCode === 200
        && outcome.kind === "retryable_failure" && (outcome.reason === "STREAM_ENDED_WITHOUT_COMPLETION" && upstreamEnded
          || outcome.reason === "ECONNRESET" && outcome.origin === "upstream_transport")
        && policy.acceptance === "accepted" && policy.category === "temporary"
        && !localRejection && !terminalFailure && !upstreamFailure && !sawCompaction && !sawNonLocalSideEffect
        && !requestState.cancelled && !downstream.destroyed && !downstream.writableEnded && !waitingForDrain
        && deliveredResponseCreated;
      const handoff = cleanToolDisconnect && (handoffToolPublished || hiddenTools.size)
        && !holdingToolDone && (deliveredExecutableToolDone || !sawExecutableToolDone)
        ? httpToolHandoff.receipt(hiddenTools) : null;
      const bufferedHandoff = cleanToolDisconnect && holdingToolDone && !deliveredExecutableToolDone
        && !sawCompleted && !upstream.recoveryReconciliationRequired && !options.requestEffectsPossible
        ? httpToolHandoff.bufferedReceipt() : null;
       resolve({ ...outcome, phase, endCause, policy, httpStatus: upstreamStatusCode,
         ...(!upstreamClient && upstreamResponse && !terminalFailure && QUIET_HTTP_REJECTION_STATUSES.has(upstreamStatusCode)
           ? { observedHttpRejectionStatus: upstreamStatusCode } : {}),
        ...(options.preserveUpstreamFailure && terminalFailure ? { upstreamFailureEvent: upstreamFailure } : {}),
        ...(localRejection ? { localRejection, previousFailure } : {}),
        requestAccepted: policy.acceptance,
        requestTransmissionState: transmission, contextPreparationHint: contextHint?.contextPreparationHint ?? null,
        transportRetryWithoutOutput: upstream.canRetryWithoutOutput,
        transportReconciliationRequired: upstream.recoveryReconciliationRequired === true || directHttpDeliveryUnresolved,
        transportAcceptance: rawAcceptance,
        failureDiagnostics: diagnostics,
        httpToolHandoff: handoff, handoffToolPublished, bufferedHandoff,
         stagedLocalToolReset,
         observedLocalToolForStaging: Boolean(localToolStaging && (sawLocalTool || localToolStaging.stagedTool)),
        elapsedMs: Date.now() - startedAt, uploadAllowanceMs, firstProgressDelayMs: waitBudget?.firstProgressDelayMs() ?? null,
        ...(!sawCompaction ? { ...waitBudget?.snapshot(Date.now()), progressIdentityState: progressTracker.snapshot() } : {}),
        progressObserved: lastProgressAt !== null,
        deliveredResponseCreated, deliveredCompactionOutput, visibleOutputWritten,
        frames, sawContent, sawReplayUnsafeContent, sawSubstantiveWork, sawExecutableToolDone, deliveredExecutableToolDone, holdingToolDone, preparationPending: preparation.active(), sawTool, sawCompaction, sawHostedTool, sawNonLocalSideEffect, toolItemTypes: [...toolItemTypes], toolNames: [...toolNames] });
    };
    const abortWith = (reason) => {
      upstreamResponse?.destroy();
      upstream.destroy(Object.assign(new Error(reason), { code: reason }));
      const category = reason === "TOOL_PREPARATION_TIMEOUT" ? "tool_preparation"
        : reason === "TOOL_COMPLETION_TIMEOUT" ? "tool_completion" : null;
      finish({ kind: reason.startsWith("ADAPTIVE_") ? "adaptive_wait_timeout" : category ? "local_phase_timeout" : "retryable_failure", reason,
        origin: isDirtyModelConnectionFault(reason) ? "upstream_transport" : /TIMEOUT$/u.test(reason) ? "local_timer" : "local_limit",
        ...(category || /TIMEOUT$/u.test(reason) ? { failure: { category: category ?? "local_timer" } } : {}), upstreamHeaders });
    };
    const noteCustomToolInputProgress = (type, now) => {
      if (type !== "response.custom_tool_call_input.delta") return;
      customToolInputStartedAt ??= now;
      customToolInputProgressCount = Math.min(8, customToolInputProgressCount + 1);
    };
    const customToolInputDeadline = () => {
      if (sawCompaction || holdingToolDone || sawExecutableToolDone || preparation.active()
        || lastProgressType !== "response.custom_tool_call_input.delta" || customToolInputProgressCount < 8
        || lastProgressAt - customToolInputStartedAt < adaptiveStreamMinSpanMs) return null;
      const waitDeadlineAt = waitBudget.deadline();
      const idleDeadlineAt = (currentChunkAt ?? lastProgressAt) + upstreamIdleTimeoutMs;
      return idleDeadlineAt < waitDeadlineAt
        ? { at: idleDeadlineAt, reason: "TOOL_INPUT_UPSTREAM_IDLE_TIMEOUT" }
        : { at: waitDeadlineAt, reason: "ADAPTIVE_WAIT_LIMIT" };
    };
    const adaptiveDeadlineExpired = () => {
      if (settled || requestState.cancelled) return true;
      if (completionPending) return false;
      if (sawCompaction) return false;
      let deadline = customToolInputDeadline()
        ?? (adaptive?.active() ? adaptive.deadline(normalDeadline, normalReason) : null);
      const waitDeadlineAt = waitBudget?.deadline();
      if (waitDeadlineAt !== undefined && (!deadline || waitDeadlineAt < deadline.at)) {
        deadline = { at: waitDeadlineAt, reason: "ADAPTIVE_WAIT_LIMIT" };
      }
      if (!deadline) return false;
      if (Date.now() < deadline.at) return false;
      abortWith(deadline.reason);
      return true;
    };
    const armTimer = (timeoutMs, reason, preserveNormalDeadline = false) => {
      clearTimeout(timer);
      if (!sawCompaction) {
        if (!preserveNormalDeadline) {
          normalDeadline = Date.now() + timeoutMs;
          normalReason = reason;
        }
        timeoutMs = Math.max(0, preparation.deadline(normalDeadline) - Date.now());
        if (preparation.active()) reason = "TOOL_PREPARATION_TIMEOUT";
        else if (holdingToolDone && toolItemTypes.has("function_call")) reason = "TOOL_COMPLETION_TIMEOUT";
        if (adaptive?.active()) {
          const phaseDeadline = preparation.active() || holdingToolDone ? { at: Date.now() + timeoutMs, reason } : null;
          const deadline = adaptive.deadline(normalDeadline, normalReason, phaseDeadline);
          timeoutMs = Math.max(0, deadline.at - Date.now());
          reason = deadline.reason;
        }
        const waitDeadlineAt = waitBudget?.deadline();
        if (waitDeadlineAt !== undefined && waitDeadlineAt <= Date.now() + timeoutMs) {
          timeoutMs = Math.max(0, waitDeadlineAt - Date.now());
          reason = "ADAPTIVE_WAIT_LIMIT";
        }
        const toolInputDeadline = customToolInputDeadline();
        if (toolInputDeadline) {
          timeoutMs = Math.max(0, toolInputDeadline.at - Date.now());
          reason = toolInputDeadline.reason;
        }
      }
      timer = setTimeout(() => {
        if (settled || requestState.cancelled) return;
        if (waitingForDrain) return cancelDownstream();
        const now = Date.now();
        if (!sawCompaction && !preparation.active() && !holdingToolDone
          && ["FIRST_PROGRESS_TIMEOUT", "PROGRESS_IDLE_TIMEOUT"].includes(reason) && adaptive?.tryProbe(now)) {
          armTimer(0, normalReason, true);
          return;
        }
        onEvent({
          type: "attempt_progress_timeout",
          reason,
          timeoutMs,
          elapsedMs: now - startedAt,
          frames,
          sawContent,
          sawTool,
          sawCompaction,
          toolItemTypes: [...toolItemTypes],
          toolNames: [...toolNames],
          firstFrameDelayMs: firstFrameAt ? firstFrameAt - startedAt : null,
          msSinceLastFrame: lastFrameAt ? now - lastFrameAt : null,
          msSinceLastProgress: lastProgressAt ? now - lastProgressAt : null,
          lastFrameType,
          lastProgressType,
          lastToolType,
          upstreamHeaderState: summarizeUpstreamHeaders(upstreamHeaders),
        });
        abortWith(reason);
      }, timeoutMs);
      timer.unref?.();
    };
    const writeFrame = (wire, deliveredEvent = parseSseFrame(wire).event, publishHandoffTool = false) => {
      if (adaptiveDeadlineExpired()) return false;
      if (downstream.destroyed || downstream.writableEnded) {
        cancelDownstream();
        return false;
      }
      let recorded;
      if (deliveredEvent?.type === "response.output_item.done") {
        if (publishHandoffTool) {
          try {
            recorded = options.onToolDone?.(deliveredEvent.item);
            if (recorded !== true) throw new Error("The tool delivery has no persisted receipt");
          } catch (error) {
            finish({ kind: "failed", reason: error?.code ?? "MODEL_OPERATION_HTTP_TOOL_RECORD_FAILED",
              httpToolRecordFailed: true, upstreamHeaders });
            return false;
          }
        } else recorded = options.onToolDone?.(deliveredEvent.item);
      }
      ensureSseHead(downstream, upstreamHeaders);
      if (!downstream.write(wire) && !waitingForDrain) {
        waitingForDrain = true;
        upstreamResponse?.pause();
        downstream.once("drain", resumeAfterDrain);
        clearTimeout(drainTimer);
        drainTimer = setTimeout(cancelDownstream, upstreamIdleTimeoutMs);
        drainTimer.unref?.();
      }
      requestState.downstreamFrames += 1;
      if (deliveredEvent?.type === "response.created" || deliveredEvent?.response?.id || deliveredEvent?.response_id) {
        deliveredResponseCreated = true;
      }
      if (sawCompaction && compactionOutputWasDelivered(deliveredEvent)) deliveredCompactionOutput = true;
      if (isExecutableToolDone(deliveredEvent)) deliveredExecutableToolDone = true;
      if (publishHandoffTool) {
        handoffToolPublished = true;
        requestState.httpHandoffToolPublished = true;
      }
      httpToolHandoff?.markDelivered(deliveredEvent, recorded);
      if (publishHandoffTool) requestState.publishedNotice = httpToolHandoff.published();
      if (modelEventCommitsClientOutput(deliveredEvent)) {
        visibleOutputWritten = true;
        upstream.noteOutputPublished?.();
      }
      requestState.recovery.markDelivered(deliveredEvent);
      return true;
    };
    const writeWire = (wire, publishHandoffTool = false) => {
      const event = parseSseFrame(wire).event;
      if (stagedStart.length && (event?.response || event?.response_id || isResponsesProtocolType(event?.type ?? "")
        || localToolStaging?.stagedTool && !localToolStaging.open)) {
        const pending = stagedStart;
        stagedStart = [];
        stagedStartBytes = 0;
        for (const entry of pending) {
          requestState.recovery.observe(entry.event);
          if (!writeFrame(entry.wire, entry.event)) return false;
        }
      }
      return writeFrame(wire, event, publishHandoffTool);
    };
    const holdToolWire = (wire) => {
      heldBytes += Buffer.byteLength(wire, "utf8");
      if (heldBytes + stagedStartBytes > maxBufferedResponseBytes) {
        abortWith("TOOL_BUFFER_LIMIT");
        return false;
      }
      heldAfterTool.push(wire);
      return true;
    };
    const flushHeldAfterTool = () => {
      if (adaptiveDeadlineExpired()) return false;
      while (heldAfterTool.length > 0) {
        if (waitingForDrain) return false;
        const wire = heldAfterTool.shift();
        heldBytes -= Buffer.byteLength(wire, "utf8");
        if (!writeWire(wire)) return false;
      }
      heldBytes = 0;
      holdingToolDone = false;
      return true;
    };
    const cancelDownstream = () => {
      if (settled) return;
      requestState.cancelled = true;
      upstreamResponse?.destroy();
      upstream.destroy();
      downstream.destroy();
    };
    const onDownstreamFinished = () => {
      if (completionPending) finish({ kind: "completed", reason: "RESPONSE_COMPLETED" });
    };
    const finishDelivery = () => {
      if (settled || requestState.cancelled || !flushHeldAfterTool() || waitingForDrain) return;
      if (!downstream.destroyed && !downstream.writableEnded) downstream.end();
      if (downstream.writableFinished) onDownstreamFinished();
    };
    const resumeAfterDrain = () => {
      waitingForDrain = false;
      clearTimeout(drainTimer);
      if (settled || requestState.cancelled) return;
      if (completionPending) return finishDelivery();
      parser?.resume();
      if (upstreamEnded && !waitingForDrain && !completionPending) finishUpstreamResponse?.();
      if (!settled && !waitingForDrain && !completionPending) upstreamResponse?.resume();
    };
    const noteProgress = (time, type) => {
      requestState.onBusinessProgress?.({ progressType: type, observedAt: time });
      if (waitBudget?.noteProgress(time)) {
        onEvent({ type: "first_progress_observed", elapsedMs: time - startedAt, progressType: type,
          encodedBytes: requestBody.bytes, uploadAllowanceMs });
      }
    };
    let packetSequence = 0;
    let packetGeneration = null;
    let packetWireBytes = 0;
    let acknowledgedBytes = 0;
    requestState.onPacketSending = (progress) => {
      if (settled || requestState.cancelled || lastProgressAt !== null
        || progress?.operationId !== requestState.requestId || progress?.sessionKey !== requestState.threadId
        || progress.phase !== "packet_sending" || progress.businessProgress !== false
        || !Number.isSafeInteger(progress.sequence) || progress.sequence <= packetSequence
        || !Number.isSafeInteger(progress.wireBytes) || progress.wireBytes < 0) return 0;
      if (progress.inheritedUpload !== true && progress.newlySentBytes > 0) options.beforeUpstreamRequest?.();
      packetSequence = progress.sequence;
      packetGeneration = progress.generation;
      packetWireBytes = progress.wireBytes;
      acknowledgedBytes = 0;
      const observedAt = Date.now();
      const packetUploadAllowanceMs = requestUploadAllowanceMs(progress.wireBytes, uploadAllowanceMsPerMiB, maxUploadAllowanceMs);
      waitBudget?.noteUpload(observedAt, packetUploadAllowanceMs);
      armTimer(firstProgressTimeoutMs + packetUploadAllowanceMs, "FIRST_PROGRESS_TIMEOUT");
      onEvent({ type: "incremental_packet_upload_started", requestId: requestState.requestId,
        threadId: requestState.threadId, sequence: progress.sequence, generation: progress.generation,
        packetWireBytes: progress.wireBytes, warm: progress.warm, uploadAllowanceMs: packetUploadAllowanceMs, cacheDecision: progress.cacheDecision,
        inheritedUpload: progress.inheritedUpload === true, newlySentBytes: progress.inheritedUpload === true ? 0 : progress.wireBytes,
        firstProgressDeadlineAt: normalDeadline, waitDeadlineAt: waitBudget?.deadline(), businessProgress: false });
      return packetUploadAllowanceMs;
    };
    requestState.onUploadProgress = (progress) => {
      if (settled || requestState.cancelled || lastProgressAt !== null
        || progress?.operationId !== requestState.requestId || progress?.sessionKey !== requestState.threadId
        || progress.phase !== "packet_upload_progress" || progress.businessProgress !== false
        || progress.sequence !== packetSequence || progress.generation !== packetGeneration
        || progress.wireBytes !== packetWireBytes || !Number.isSafeInteger(progress.acknowledgedBytes)
        || progress.acknowledgedBytes <= acknowledgedBytes || progress.acknowledgedBytes > packetWireBytes) return;
      acknowledgedBytes = progress.acknowledgedBytes;
      const observedAt = Date.now();
      const remainingBytes = packetWireBytes - acknowledgedBytes;
      const remainingAllowanceMs = requestUploadAllowanceMs(remainingBytes, uploadAllowanceMsPerMiB, maxUploadAllowanceMs);
      waitBudget?.noteUpload(observedAt, remainingAllowanceMs);
      armTimer(firstProgressTimeoutMs + remainingAllowanceMs, "FIRST_PROGRESS_TIMEOUT");
      const uploadTelemetry = Object.fromEntries([
        "uploadElapsedMs", "sendCallbackMs", "sendCallbackMaxMs", "pingRttMs", "pingSendCallbackMs",
        "pingCallbackToPongMs", "uploadWindow", "outstandingBytes", "uploadBytesPerSecond", "pendingAcknowledgements",
      ].map(field => [field, progress[field]]).filter(([, value]) => value === null || (Number.isFinite(value) && value >= 0)));
      onEvent({ type: "incremental_packet_upload_progress", requestId: requestState.requestId,
        threadId: requestState.threadId, sequence: packetSequence, generation: packetGeneration,
        packetWireBytes, acknowledgedBytes, remainingBytes, uploadAllowanceMs: remainingAllowanceMs,
        inheritedUpload: progress.inheritedUpload === true,
        ...uploadTelemetry,
        firstProgressDeadlineAt: normalDeadline, waitDeadlineAt: waitBudget?.deadline(), businessProgress: false });
      return remainingAllowanceMs;
    };
    let preparationSequence = 0;
    requestState.onPreparationProgress = (progress) => {
      if (settled || requestState.cancelled || lastProgressAt !== null
        || progress?.operationId !== requestState.requestId || progress?.sessionKey !== requestState.threadId
        || progress.phase !== "prewarm_completed" || progress.businessProgress !== false
        || !Number.isSafeInteger(progress.sequence) || progress.sequence <= preparationSequence) return;
      preparationSequence = progress.sequence;
      waitBudget?.notePreparation(Date.now());
      onEvent({ type: "incremental_prewarm_progress", requestId: requestState.requestId,
        threadId: requestState.threadId, sequence: progress.sequence,
        preparedPackets: progress.preparedPackets, preparedInputItems: progress.preparedInputItems,
        remainingPackets: progress.remainingPackets, businessProgress: false });
    };
    const completeFromUpstream = (wire) => {
      if (adaptiveDeadlineExpired()) return;
      completionPending = true;
      clearTimeout(timer);
      if (holdingToolDone) {
        if (!holdToolWire(wire)) return;
      } else {
        if (!writeWire(wire)) return;
      }
      upstreamResponse?.pause();
      finishDelivery();
    };

    options.beforeUpstreamRequest?.();
    const upstream = client.request(targetUrl, {
      method,
      headers: { ...sanitizeForwardHeaders(headers, targetUrl.host, requestBody.bytes), "accept-encoding": "identity" },
    });
    if (!upstreamClient && upstream.transport !== "websocket") {
      options.observeDirectHttpTransmission?.(() => directHttpConnected(targetUrl, failureDiagnostics.snapshot())
        ? requestTransmissionState : "not_sent");
    }
    upstream.once("socket", (socket) => {
      if (settled) return;
      diagnosticSocket = socket;
      failureDiagnostics.socketAssigned({ reusedSocket: upstream.reusedSocket === true });
      socket.once("connect", noteConnection);
      if (socket.encrypted) socket.once("secureConnect", noteTlsConnection);
    });
    requestState.currentAbort = () => {
      upstream.cancelAndDrain?.();
      upstreamResponse?.destroy();
      upstream.destroy();
      finish({ kind: "cancelled", reason: "DOWNSTREAM_CANCELLED" });
    };
    downstream.once("finish", onDownstreamFinished);
    downstream.once("error", cancelDownstream);
    armTimer(compactionRequest ? compactionAttemptTimeoutMs : firstProgressTimeoutMs + uploadAllowanceMs,
      compactionRequest ? "COMPACTION_CONTROL_TIMEOUT" : "FIRST_PROGRESS_TIMEOUT");

    upstream.once("response", async (response) => {
      upstreamResponse = response;
      upstreamHeaders = response.headers;
      const statusCode = response.statusCode ?? 502;
      upstreamStatusCode = statusCode;
      failureDiagnostics.responseStarted(statusCode, upstreamHeaders);
      response.on("data", (chunk) => failureDiagnostics.responseData(chunk.length));
      observation?.headers(response.headers, statusCode);
      const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
      advertisedResponsesSse = contentType.includes("text/event-stream");
      if (options.stageLocalHttpTools && statusCode === 200 && advertisedResponsesSse) {
        localToolStaging = createHttpLocalToolStaging(Math.min(maxBufferedResponseBytes, HTTP_LOCAL_TOOL_STAGING_BYTES));
      }
      if (options.httpHandoffDeclarations && statusCode === 200 && /^text\/event-stream(?:\s*;|\s*$)/u.test(contentType)
        && (!response.headers["content-encoding"] || response.headers["content-encoding"] === "identity")) {
        httpToolHandoff = createHttpToolHandoff(options.httpHandoffDeclarations,
          Math.min(maxBufferedResponseBytes, HTTP_LOCAL_TOOL_STAGING_BYTES), options.deferNativeToolHandoff, options.knownFunctions);
      }
      onEvent({
        type: "upstream_response_started",
        statusCode,
        contentType: contentType.slice(0, 160) || null,
        advertisedResponsesSse,
        upstreamHeaderState: summarizeUpstreamHeaders(upstreamHeaders),
      });
      if (statusCode < 200 || statusCode >= 300) {
        try {
          const responseBody = await collectResponseBody(response, Math.min(maxBufferedResponseBytes, 1024 * 1024));
          if (requestState.cancelled) return finish({ kind: "cancelled", reason: "DOWNSTREAM_CANCELLED" });
          const failure = responseFailureDetailsFromBody(responseBody, observation,
            !upstreamClient && QUIET_HTTP_REJECTION_STATUSES.has(statusCode));
          failureDiagnostics.httpFailure(responseBody, failure);
          if (failure.safetyPolicy) return finish({ kind: "permanent_failure", reason: failure.code, failure, upstreamHeaders });
          if (failure.category === "usage_limit") return finish({ kind: "usage_limit", reason: `HTTP_${statusCode}`, failure, upstreamHeaders });
          if (failure.category === "permanent") return finish({ kind: "permanent_failure", reason: failure.code ?? `HTTP_${statusCode}`, failure, upstreamHeaders });
          if (retryableStatus(statusCode) || failure.category === "capacity" || failure.category === "transient") {
            return finish({ kind: "retryable_failure", reason: `HTTP_${statusCode}`, failure, upstreamHeaders });
          }
          return finish({ kind: "permanent_failure", reason: `HTTP_${statusCode}`, failure, upstreamHeaders });
        } catch (error) {
          if (requestState.cancelled) return finish({ kind: "cancelled", reason: "DOWNSTREAM_CANCELLED" });
          onEvent({ type: "upstream_error_body_unavailable", statusCode, reason: error.code ?? "HTTP_BODY_ERROR" });
          failureDiagnostics.transportError("response", error);
          return finish({ kind: retryableStatus(statusCode) ? "retryable_failure" : "permanent_failure", reason: `HTTP_${statusCode}`, upstreamHeaders });
        }
      }

      const openedSse = ensureSseHead(downstream, upstreamHeaders);
      downstream.flushHeaders?.();
      if (openedSse && upstreamClient && !upstreamHeaders["content-encoding"]) {
        requestState.wsResponseHeadBytes = downstream.socket?.bytesWritten;
        requestState.wsResponseSocket = downstream.socket;
        requestState.wsResponseKeepaliveBytes = 0;
        requestState.keepaliveAccountingPending = false;
        requestState.keepaliveAccountingDirty = false;
      }
      if (advertisedResponsesSse) options.onSseReady?.();
      parser = createSseFrameParser((wire, frame) => {
        if (adaptiveDeadlineExpired()) return;
        if (handoffToolPublished && !/\r?\n\r?\n$/u.test(wire)) return abortWith("SSE_INVALID_RESPONSE_EVENT");
        frames += 1;
        const parsed = parseSseFrame(frame);
        const event = parsed.event;
        const type = parsed.type;
        const compactionProgress = isCompactionProgressEvent(event);
        const boundInterruptFailure = event && upstream.isBoundInterruptFailure?.(event) === true;
        const effect = event ? modelResponseEffect(event, { compactionProgress, control: boundInterruptFailure, establishedResponseId }) : null;
        httpToolHandoff?.observe(event, wire, effect, compactionProgress);
        if (effect?.hostedExecution) sawNonLocalSideEffect = sawHostedTool = true;
        const stageLocalTool = localToolStaging?.observe(event, wire, { effect, compactionProgress,
          responseId: establishedResponseId, bufferedBytes: stagedStartBytes, bufferedFrames: stagedStart.length, now: Date.now() });
        if (emptyCapacityPrelude && event) {
          emptyCapacityPrelude = (isIndependentKeepalive(event) || type === "response.created"
            || type === "response.failed" || type === "error") && !effect?.invalidFrame && emptyCapacityEnvelope(event);
        }
        if (effect?.invalidFrame && !["error", "response.failed", "response.incomplete"].includes(type)
          || advertisedResponsesSse && !event && !parsed.doneMarker && /^data:[ \t]*\S/mu.test(frame)) {
          return abortWith("SSE_INVALID_RESPONSE_EVENT");
        }
        if (effect?.opaqueControl) return;
        const withholdTool = !holdingToolDone && httpToolHandoff?.canHold(event);
        if (!withholdTool && withheld.length && !isIndependentKeepalive(event)) {
          hiddenTools.clear();
          for (const prior of withheld) {
            requestState.recovery.observe(prior.event);
            if (!writeFrame(prior.wire, prior.event)) return;
          }
          withheld.length = 0;
        }
        const nestedResponseId = event?.response?.id;
        const topResponseId = event?.response_id;
        if (nestedResponseId !== undefined && topResponseId !== undefined && nestedResponseId !== topResponseId
          || establishedResponseId && (nestedResponseId ?? topResponseId) != null
            && (nestedResponseId ?? topResponseId) !== establishedResponseId) return abortWith("SSE_INVALID_RESPONSE_EVENT");
        if (type === "response.created" && typeof nestedResponseId === "string" && nestedResponseId) {
          establishedResponseId = nestedResponseId;
        }
        compactionResult?.observe(event);
        if (compactionResult && type === "response.completed" && !compactionResult.completed(event)) {
          return abortWith("SSE_INVALID_RESPONSE_EVENT");
        }
        if (requestState.internalMemory && type === "response.completed" && Array.isArray(event?.response?.output)) {
          requestState.internalMemoryToolOutput = event.response.output.some(item => ["function_call", "custom_tool_call", "local_shell_call",
            "computer_call", "mcp_call", "tool_search_call"].includes(item?.type));
        }
        if (type === "response.created" || type === "response.in_progress" || type === "response.completed") modelResponseStarted = true;
        const freshProgressEvent = progressTracker.observe(event);
        observation?.event(event);
        const now = Date.now();
        firstFrameAt ??= now;
        lastFrameAt = now;
        lastFrameType = type ?? (parsed.doneMarker ? "[DONE]" : null);
        adaptive?.observe(event, currentChunkAt ?? now);
        if (isResponsesProtocolType(type ?? "")) sawResponsesProtocol = true;
        const readOnlyToolProgress = isReadOnlyModelToolProgress(event);
        const stageStart = options.deferEmptyResponseStart && !deliveredResponseCreated && !visibleOutputWritten && !holdingToolDone
          && (!localToolStaging?.stagedTool || localToolStaging.open)
          && !sawNonLocalSideEffect && (compactionProgress || readOnlyToolProgress || isNativeReasoningProgressEvent(event)
            || localToolStaging?.open && isIndependentKeepalive(event) && (event.response != null || event.response_id != null)
            || ["response.created", "response.in_progress", "response.queued"].includes(type)
              && !compactionOutputWasDelivered(event) && !event?.error && !event?.response?.error);
        if (stageStart) {
          stagedStartBytes += Buffer.byteLength(wire);
          if (stagedStartBytes > maxBufferedResponseBytes) return abortWith("SSE_FRAME_LIMIT");
          stagedStart.push({ wire, event });
        } else if (!stageLocalTool && !withholdTool) requestState.recovery.observe(event);
        const contextControlFunction = event?.item?.type === "function_call" && CONTEXT_CONTROL_FUNCTION_NAMES.has(event.item.name);
        const preparationWasActive = preparation.active();
        preparation.observe(event, now);
        if (!sawCompaction && (preparationWasActive || preparation.active())) {
          armTimer(Math.max(0, normalDeadline - now), normalReason, true);
        }
        const startedCompaction = !sawCompaction && (compactionProgress || COMPACTION_CONTROL_TYPES.has(event?.item?.type));
        if (startedCompaction) {
          sawCompaction = true;
          requestState.compactionObserved = true;
          onEvent({ type: "compaction_control_passthrough", itemType: event.item?.type ?? "compaction", functionName: null, timeoutMs: compactionAttemptTimeoutMs });
        }
        if (startedCompaction || compactionProgress) armTimer(Math.max(0, startedAt + compactionAttemptTimeoutMs - now), "COMPACTION_CONTROL_TIMEOUT");
        const finalizedFunctionArguments = type === "response.function_call_arguments.done"
          && typeof event.arguments === "string" && event.arguments.length > 0;
        const completedReasoningProgress = observeReasoningProgress(event);
        if (completedReasoningProgress) completedReasoningIds.add(event.item.id);
        const meaningfulProgress = freshProgressEvent && (eventPayloadHasContent(event) || finalizedFunctionArguments || completedReasoningProgress);
        if (meaningfulProgress && !isRetrySafeReasoningProgress(event, completedReasoningProgress)) sawReplayUnsafeContent = true;
        if (!sawCompaction && meaningfulProgress) {
          sawContent = true;
          lastProgressAt = now;
          lastProgressType = type ?? null;
          noteProgress(now, lastProgressType);
          noteCustomToolInputProgress(lastProgressType, now);
          const toolInputProgress = !sawExecutableToolDone && isToolInputProgressType(type);
          const progressTimeoutMs = toolInputProgress ? toolInputProgressIdleTimeoutMs
            : !holdingToolDone && isRetrySafeReasoningProgress(event, completedReasoningProgress) ? reasoningProgressIdleTimeoutMs : progressIdleTimeoutMs;
          armTimer(progressTimeoutMs, "PROGRESS_IDLE_TIMEOUT");
        }
        if (stageStart) {
          if (!sawCompaction && readOnlyToolProgress && freshProgressEvent) {
            lastProgressAt = now;
            lastProgressType = type;
            armTimer(progressIdleTimeoutMs, "PROGRESS_IDLE_TIMEOUT");
          }
          return;
        }
        if (eventHasSubstantiveWork(event)) sawSubstantiveWork = true;
        if (["function_call", "custom_tool_call", "local_shell_call"].includes(event?.item?.type)
          || /^response\.(?:function_call_arguments|custom_tool_call_input|local_shell_call)\./u.test(type ?? "")) sawLocalTool = true;
        if (isToolEvent(event)) {
          sawTool = true;
          lastToolType = type ?? null;
          if (event.item?.name && toolNames.size < 16) {
            const functionName = String(event.item.name).replace(/[^a-zA-Z0-9_.:-]/gu, "_").slice(0,96);
            if (!toolNames.has(functionName)) {
              toolNames.add(functionName);
              onEvent({ type: "tool_call_observed", itemType: event.item.type, functionName, toolIdentityHash: toolIdentityHash(event.item), eventType: type, argumentBytes: typeof event.item.arguments === "string" ? Buffer.byteLength(event.item.arguments, "utf8") : null, contextControlFunction });
            }
          }
          if (event.item?.type) {
            toolItemTypes.add(event.item.type);
          }
        }
        if (type === "response.failed" || type === "response.incomplete" || type === "error") {
          if (type !== "error") requestState.terminalFailureEvent = event;
          upstreamFailure = responseFailureSignals(event);
          terminalFailure = responseFailureDetails(event);
          if (terminalFailure.category === "capacity" || terminalFailure.code === "invalid_request_error") {
            terminalFailure.emptyCapacityEnvelope = emptyCapacityPrelude && (type === "error"
              || type === "response.failed" && event.response?.status === "failed"
                && Array.isArray(event.response.output) && event.response.output.length === 0);
          }
          if (terminalFailure.statusCode !== null) upstreamStatusCode = terminalFailure.statusCode;
          const kind = terminalFailure.category === "usage_limit"
            ? "usage_limit"
            : terminalFailure.category === "permanent"
              ? "permanent_failure"
              : "retryable_failure";
          finish({ kind, reason: terminalFailure.code ?? "RESPONSE_FAILED", failure: terminalFailure, upstreamHeaders });
          upstreamResponse?.destroy();
          upstream.destroy();
          return;
        }
        if (parsed.doneMarker && !sawCompleted) return;
        if (type === "response.completed") {
          options.onCompletedEvent?.(event);
          sawCompleted = true;
          completeFromUpstream(wire);
          return;
        }

        if (sawCompaction) {
          writeWire(wire);
          return;
        }

        if (adaptive?.active()) armTimer(0, normalReason, true);

        if (isIndependentKeepalive(event)) {
          writeWire(holdingToolDone ? sseFrame({ type: "proxy.keepalive" }) : wire);
          return;
        }
        if (holdingToolDone) {
          holdToolWire(wire);
          return;
        }
        if (withholdTool) {
          hiddenTools.add(event.output_index);
          withheld.push({ event, wire });
          return;
        }
        if (isExecutableToolDone(event)) {
          sawExecutableToolDone = true;
          if (httpToolHandoff?.canPublish(event)) {
            armTimer(progressIdleTimeoutMs, "PROGRESS_IDLE_TIMEOUT");
            writeWire(wire, true);
            return;
          }
          holdingToolDone = true;
          armTimer(progressIdleTimeoutMs, "PROGRESS_IDLE_TIMEOUT");
          holdToolWire(wire);
          return;
        }
        if (stageLocalTool && !deliveredResponseCreated && !visibleOutputWritten) {
          stagedStartBytes += Buffer.byteLength(wire);
          stagedStart.push({ wire, event });
          return;
        }
        writeWire(wire);
      }, {
        maximumPendingBytes: maxBufferedResponseBytes,
        shouldPause: () => waitingForDrain || completionPending || settled || requestState.cancelled,
        classifyPartialProgress: frame => partialResponsesSseProgress(frame, completedReasoningIds),
        onPartialProgress: progress => {
            if (settled || requestState.cancelled || sawCompaction) return;
            if (adaptiveDeadlineExpired()) return;
            const now = Date.now();
            adaptive?.notePartialProgress(now);
            if (progress.argumentsProgress) {
              preparation.observe({ type: "response.function_call_arguments.delta", delta: "fragment" }, now);
            }
            sawContent = true;
            if (!RETRY_SAFE_REASONING_DELTAS.has(progress.type) && !progress.reasoningId) sawReplayUnsafeContent = true;
            lastProgressAt = now;
            lastProgressType = progress.type;
            noteProgress(now, lastProgressType);
            noteCustomToolInputProgress(lastProgressType, now);
            const progressTimeoutMs = (progress.argumentsProgress || isToolInputProgressType(progress.type)) && !sawExecutableToolDone
              ? toolInputProgressIdleTimeoutMs : !holdingToolDone && (RETRY_SAFE_REASONING_DELTAS.has(progress.type) || progress.reasoningId)
                ? reasoningProgressIdleTimeoutMs : progressIdleTimeoutMs;
            armTimer(progressTimeoutMs, "PROGRESS_IDLE_TIMEOUT");
        },
        onError: (error) => {
          if (settled || requestState.cancelled) return;
          if (error.code === "SSE_FRAME_LIMIT") return abortWith(error.code);
          finish({ kind: "retryable_failure", reason: error.code ?? "SSE_PARSE_ERROR", upstreamHeaders });
          upstreamResponse?.destroy();
          upstream.destroy();
        },
      });
      response.on("data", (chunk) => {
        currentChunkAt = Date.now();
        localToolStaging?.addBytes(chunk.length);
        httpToolHandoff?.addBytes(chunk.length);
        if (!advertisedResponsesSse && frames === 0 && rawBodyBeforeProtocolBytes <= 1024 * 1024) {
          rawBodyBeforeProtocol.push(chunk);
          rawBodyBeforeProtocolBytes += chunk.length;
        }
        parser.push(chunk);
        if (!settled && !requestState.cancelled && customToolInputDeadline()) armTimer(0, normalReason, true);
      });
      finishUpstreamResponse = () => {
        if (waitingForDrain) return;
        parser.end();
        if (waitingForDrain || completionPending) return;
        if (settled) return;
        if (requestState.cancelled) return finish({ kind: "cancelled", reason: "DOWNSTREAM_CANCELLED" });
        if (sawCompleted) {
          if (!flushHeldAfterTool()) return;
          if (!downstream.destroyed && !downstream.writableEnded) downstream.end();
          return finish({ kind: "completed", reason: "RESPONSE_COMPLETED" });
        }
        if (terminalFailure?.category === "usage_limit") {
          return finish({ kind: "usage_limit", reason: "USAGE_LIMIT", failure: terminalFailure, upstreamHeaders });
        }
        if (terminalFailure?.category === "permanent") {
          return finish({ kind: "permanent_failure", reason: terminalFailure.code ?? "RESPONSE_FAILED", failure: terminalFailure, upstreamHeaders });
        }
        if (!advertisedResponsesSse && !sawResponsesProtocol && rawBodyBeforeProtocolBytes > 0 && rawBodyBeforeProtocolBytes <= 1024 * 1024) {
          const failure = responseFailureDetailsFromBody(Buffer.concat(rawBodyBeforeProtocol, rawBodyBeforeProtocolBytes), observation);
          if (failure.category === "usage_limit") {
            return finish({ kind: "usage_limit", reason: "HTTP_200_NON_SSE", failure, upstreamHeaders });
          }
          if (failure.category === "capacity" || failure.category === "transient") {
            return finish({ kind: "retryable_failure", reason: "HTTP_200_NON_SSE", failure, upstreamHeaders });
          }
          return finish({ kind: "permanent_failure", reason: "HTTP_200_NON_SSE", failure, upstreamHeaders });
        }
        return finish({
          kind: "retryable_failure",
          reason: terminalFailure?.code ?? (terminalFailure ? "RESPONSE_FAILED" : "STREAM_ENDED_WITHOUT_COMPLETION"),
          failure: terminalFailure,
          upstreamHeaders,
        });
      };
      response.once("end", () => {
        upstreamEnded = true;
        finishUpstreamResponse();
      });
      response.once("error", (error) => {
        if (settled || requestState.cancelled) return;
        if (error.recoveryStatePendingAdmission === true) return finish({ kind: "failed", reason: error.code, pendingAdmissionError: error });
        upstreamFailure = error.upstreamFailureSignals ?? error.upstreamError ?? upstreamFailure;
        localRejection = error.localRejection === true;
        previousFailure = error.previousFailure;
        explicitAcceptance = error.requestAccepted ?? explicitAcceptance;
        if (error.requestTransmissionState) requestTransmissionState = error.requestTransmissionState;
        if (Number.isInteger(error.httpStatus)) upstreamStatusCode = error.httpStatus;
        failureDiagnostics.transportError("response", error);
        finish({ kind: "retryable_failure", reason: error.code ?? "STREAM_ERROR", origin: "upstream_transport", upstreamHeaders,
          diagnosticFailure: upstreamFailure ? safeFailureIdentity(error.upstreamError ?? upstreamFailure) : null });
      });
    });
    upstream.once("error", (error) => {
      if (settled || requestState.cancelled) return;
      if (error.recoveryStatePendingAdmission === true) return finish({ kind: "failed", reason: error.code, pendingAdmissionError: error });
      upstreamFailure = error.upstreamFailureSignals ?? error.upstreamError ?? upstreamFailure;
      localRejection = error.localRejection === true;
      previousFailure = error.previousFailure;
      explicitAcceptance = error.requestAccepted;
      if (error.requestTransmissionState) requestTransmissionState = error.requestTransmissionState;
      if (Number.isInteger(error.httpStatus)) upstreamStatusCode = error.httpStatus;
      failureDiagnostics.transportError("request", error);
      finish({ kind: "retryable_failure", reason: error.code ?? "UPSTREAM_ERROR", origin: "upstream_transport", upstreamHeaders,
        diagnosticFailure: upstreamFailure ? safeFailureIdentity(error.upstreamError ?? upstreamFailure) : null });
    });
    requestTransmissionState = "started";
    requestBody.submit(upstream, bodyBytes => {
      requestTransmissionState = "finished";
      failureDiagnostics.requestFinished(bodyBytes);
      onEvent({ type: "upstream_request_finished", elapsedMs: Date.now() - startedAt, bodyBytes,
        meaning: upstream.transport === "websocket" ? "local_adapter_body_received" : "local_os_handoff" });
    });
    observation?.submitted(nativeAttempt);
  });
}

function analyzeBufferedSse(body, observation = null, onCompletedEvent = null) {
  let sawResponsesProtocol = false;
  let terminal;
  let invalidFrame = false;
  let hostedExecution = false;
  let failure = null;
  const compactionResult = createCompactionResultCheck();
  const parser = createSseFrameParser((_wire, frame) => {
    const parsed = parseSseFrame(frame);
    const { event, type, doneMarker } = parsed;
    const effect = event && modelResponseEffect(event, { compactionProgress: isCompactionProgressEvent(event) });
    hostedExecution ||= effect?.hostedExecution === true;
    observation?.event(event);
    if (isResponsesProtocolType(type ?? "")) sawResponsesProtocol = true;
    if (!event && !doneMarker && /^data:[ \t]*\S/mu.test(frame)
      || effect?.invalidFrame
      || terminal && event && type?.startsWith("response.")) invalidFrame = true;
    compactionResult.observe(event);
    if (type === "response.completed") {
      if (!compactionResult.completed(event)) invalidFrame = true;
      else terminal = event;
    }
    if (type === "response.failed" || type === "response.incomplete" || type === "error") {
      const nextFailure = responseFailureDetails(event);
      if (!failure || (!["permanent", "usage_limit"].includes(failure.category)
        && ["permanent", "usage_limit"].includes(nextFailure.category))) failure = nextFailure;
    }
  });
  parser.push(body);
  parser.end();
  const compactionComplete = Boolean(terminal && !failure && !invalidFrame);
  if (compactionComplete) onCompletedEvent?.(terminal);
  return { sawResponsesProtocol, compactionComplete, failure, invalidFrame, hostedExecution };
}

function replyPendingCompaction(response, acceptance) {
  response.writeHead(422, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify({ error: { type: "proxy_reconciliation_required", code: "COMPACTION_RESULT_UNCONFIRMED",
    message: "The upstream compact request has no confirmed result. Its original operation was not automatically repeated.",
    ...(acceptance === "accepted" ? { requestAccepted: true } : {}),
    requestTransmissionState: "unknown" } }));
}

function executeBufferedCompactionAttempt(options) {
  const { requestBody, headers, method, targetUrl, timeoutMs, maxBufferedResponseBytes, requestState, observation, onEvent } = options;
  return new Promise((resolve) => {
    const client = requestClient(targetUrl);
    const startedAt = Date.now();
    const failureDiagnostics = createModelStreamFailureDiagnostics();
    let settled = false;
    let upstreamResponse = null;
    let requestFinished = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      observation?.ended(outcome.kind);
      clearTimeout(timer);
      requestState.currentAbort = null;
      if (!upstream.writableFinished) upstream.destroy();
      const source = outcome.statusCode >= 400 ? "http" : outcome.failure ? "sse" : "transport";
      const diagnostics = failureDiagnostics.snapshot();
      const connected = directHttpConnected(targetUrl, diagnostics);
      const requestTransmissionState = !connected ? "not_sent" : requestFinished ? "finished" : "started";
      const classified = classifyModelFailure({
        source,
        statusCode: outcome.statusCode, code: outcome.failure?.code ?? outcome.reason,
        message: outcome.failure?.message,
        requestTransmissionState,
        ...(outcome.kind === "retryable_failure"
          ? { progressObserved: false, toolDelivered: false } : {}),
        cancelled: outcome.kind === "cancelled",
      });
      const requiresReconciliation = directHttpReconciliationRequired(outcome, classified, connected, requestTransmissionState,
        { requestEffectsPossible: options.requestEffectsPossible, hostedExecution: outcome.hostedExecution });
      const policy = requiresReconciliation ? { ...classified, retryable: false } : classified;
      resolve({ ...outcome, policy, requestTransmissionState, requiresReconciliation,
        elapsedMs: Date.now() - startedAt, failureDiagnostics: diagnostics });
    };
    options.beforeUpstreamRequest?.();
    const timer = setTimeout(() => {
      if (settled || requestState.cancelled) return;
      upstreamResponse?.destroy();
      upstream.destroy(Object.assign(new Error("COMPACTION_TIMEOUT"), { code: "COMPACTION_TIMEOUT" }));
      finish({ kind: "retryable_failure", reason: "COMPACTION_TIMEOUT" });
    }, timeoutMs);
    timer.unref?.();
    const upstream = client.request(targetUrl, {
      method,
      headers: { ...sanitizeForwardHeaders(headers, targetUrl.host, requestBody.bytes), "accept-encoding": "identity" },
    });
    upstream.once("socket", socket => {
      failureDiagnostics.socketAssigned({ reusedSocket: upstream.reusedSocket === true });
      if (!socket.connecting && !socket.encrypted) failureDiagnostics.connected();
      socket.once("connect", () => failureDiagnostics.connected());
      socket.once("secureConnect", () => failureDiagnostics.connected(true));
    });
    requestState.currentAbort = () => {
      upstreamResponse?.destroy();
      upstream.destroy();
      finish({ kind: "cancelled", reason: "DOWNSTREAM_CANCELLED" });
    };
    upstream.once("response", async (response) => {
      upstreamResponse = response;
      const statusCode = response.statusCode ?? 502;
      failureDiagnostics.responseStarted(statusCode, response.headers);
      response.on("data", chunk => failureDiagnostics.responseData(chunk.length));
      observation?.headers(response.headers, statusCode);
      try {
        const responseBody = await collectResponseBody(response, maxBufferedResponseBytes);
        if (requestState.cancelled) return finish({ kind: "cancelled", reason: "DOWNSTREAM_CANCELLED" });
        const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
        if (statusCode < 200 || statusCode >= 300) {
          const failure = responseFailureDetailsFromBody(responseBody, observation);
          failureDiagnostics.httpFailure(responseBody, failure);
          const retryable = !["permanent", "usage_limit"].includes(failure.category)
            && (retryableStatus(statusCode) || failure.category === "capacity" || failure.category === "transient");
          return finish({
            kind: retryable ? "retryable_failure" : "permanent_failure",
            reason: `HTTP_${statusCode}`,
            failure,
            statusCode,
            statusMessage: response.statusMessage,
            headers: response.headers,
            body: responseBody,
          });
        }
        const analysis = analyzeBufferedSse(responseBody, observation, options.onCompletedEvent);
        if (!contentType.includes("text/event-stream") && !analysis.sawResponsesProtocol) {
          if (successfulUnaryJson(responseBody, observation, options.onCompletedEvent)) {
            return finish({ kind: "completed", statusCode, statusMessage: response.statusMessage, headers: response.headers, body: responseBody });
          }
          const failure = responseFailureDetailsFromBody(responseBody, observation);
          const retryable = !["permanent", "usage_limit"].includes(failure.category)
            && (retryableStatus(statusCode) || failure.category === "capacity" || failure.category === "transient");
          return finish({
            kind: retryable ? "retryable_failure" : "permanent_failure",
            reason: failure.code ?? "HTTP_200_NON_SSE",
            failure,
            statusCode,
            statusMessage: response.statusMessage,
            headers: response.headers,
            body: responseBody,
          });
        }
        if (analysis.compactionComplete) {
          return finish({ kind: "completed", statusCode, statusMessage: response.statusMessage, headers: response.headers, body: responseBody });
        }
        const permanent = analysis.failure?.category === "usage_limit" || analysis.failure?.category === "permanent";
        return finish({
          kind: permanent ? "permanent_failure" : "retryable_failure",
          reason: analysis.failure?.code ?? (analysis.invalidFrame ? "SSE_INVALID_RESPONSE_EVENT" : "COMPACTION_INCOMPLETE"),
          failure: analysis.failure,
          hostedExecution: analysis.hostedExecution,
          upstreamTerminalObserved: Boolean(analysis.failure),
          statusCode,
          statusMessage: response.statusMessage,
          headers: response.headers,
          body: responseBody,
        });
      } catch (error) {
        failureDiagnostics.transportError("response", error);
        finish({ kind: "retryable_failure", reason: error.code ?? "COMPACTION_STREAM_ERROR" });
      }
    });
    upstream.once("error", (error) => {
      if (settled || requestState.cancelled) return;
      failureDiagnostics.transportError("request", error);
      finish({ kind: "retryable_failure", reason: error.code ?? "UPSTREAM_ERROR" });
    });
    requestBody.submit(upstream, bodyBytes => {
      requestFinished = true;
      failureDiagnostics.requestFinished(bodyBytes);
      onEvent?.({ type: "upstream_request_finished", bodyBytes, meaning: "local_os_handoff" });
    });
    observation?.submitted();
  });
}

export function createCodexModelStreamProxy(options = {}) {
  const host = options.host ?? "127.0.0.1";
  const port = integerOption(options.port, 18435, 0, 65535, "port");
  const upstreamOrigin = new URL(options.upstreamOrigin ?? DEFAULT_UPSTREAM_ORIGIN);
  if (!["http:", "https:"].includes(upstreamOrigin.protocol)) {
    throw new Error("upstreamOrigin must use http or https");
  }
  const firstProgressTimeoutMs = integerOption(options.firstProgressTimeoutMs, DEFAULT_FIRST_PROGRESS_TIMEOUT_MS, 10, 300_000, "firstProgressTimeoutMs");
  const firstLastProgressTimeoutMs = integerOption(options.firstLastProgressTimeoutMs,
    Math.max(firstProgressTimeoutMs, Math.min(DEFAULT_FIRST_LAST_PROGRESS_TIMEOUT_MS,
      Math.round(firstProgressTimeoutMs * DEFAULT_FIRST_LAST_PROGRESS_TIMEOUT_MS / DEFAULT_FIRST_PROGRESS_TIMEOUT_MS))),
    10, 300_000, "firstLastProgressTimeoutMs");
  const rapidRetryMinimumMs = integerOption(options.rapidRetryMinimumMs,
    Math.max(firstProgressTimeoutMs, Math.min(DEFAULT_RAPID_RETRY_MINIMUM_MS,
      Math.round(firstProgressTimeoutMs * DEFAULT_RAPID_RETRY_MINIMUM_MS / DEFAULT_FIRST_PROGRESS_TIMEOUT_MS))),
    10, 300_000, "rapidRetryMinimumMs");
  const fastRetryThresholdMs = integerOption(options.fastRetryThresholdMs, 8000, 0, 300_000, "fastRetryThresholdMs");
  const fastRetryDelayMs = integerOption(options.fastRetryDelayMs, 30000, 0, 300_000, "fastRetryDelayMs");
  const retryFirstProgressTimeoutMs = integerOption(options.retryFirstProgressTimeoutMs,
    Math.max(firstProgressTimeoutMs, Math.min(DEFAULT_RETRY_PROGRESS_IDLE_TIMEOUT_MS,
      Math.round(firstProgressTimeoutMs * DEFAULT_RETRY_PROGRESS_IDLE_TIMEOUT_MS / DEFAULT_FIRST_PROGRESS_TIMEOUT_MS))),
    10, 300_000, "retryFirstProgressTimeoutMs");
  const uploadAllowanceMsPerMiB = integerOption(options.uploadAllowanceMsPerMiB, DEFAULT_UPLOAD_ALLOWANCE_MS_PER_MIB, 0, 60_000, "uploadAllowanceMsPerMiB");
  const maxUploadAllowanceMs = integerOption(options.maxUploadAllowanceMs, 128 * uploadAllowanceMsPerMiB, 0, MAX_UPLOAD_ALLOWANCE_MS, "maxUploadAllowanceMs");
  const progressIdleTimeoutMs = integerOption(options.progressIdleTimeoutMs, DEFAULT_PROGRESS_IDLE_TIMEOUT_MS, 10, 300_000, "progressIdleTimeoutMs");
  const reasoningProgressIdleTimeoutMs = integerOption(options.reasoningProgressIdleTimeoutMs,
    Math.max(progressIdleTimeoutMs, Math.min(DEFAULT_REASONING_PROGRESS_IDLE_TIMEOUT_MS,
      Math.round(progressIdleTimeoutMs * DEFAULT_REASONING_PROGRESS_IDLE_TIMEOUT_MS / DEFAULT_PROGRESS_IDLE_TIMEOUT_MS))),
    10, 300_000, "reasoningProgressIdleTimeoutMs");
  const retryProgressIdleTimeoutMs = integerOption(options.retryProgressIdleTimeoutMs,
    Math.max(progressIdleTimeoutMs, Math.min(DEFAULT_RETRY_PROGRESS_IDLE_TIMEOUT_MS,
      Math.round(progressIdleTimeoutMs * DEFAULT_RETRY_PROGRESS_IDLE_TIMEOUT_MS / DEFAULT_PROGRESS_IDLE_TIMEOUT_MS))),
    10, 300_000, "retryProgressIdleTimeoutMs");
  const adaptiveWaitLimitMs = integerOption(options.adaptiveWaitLimitMs, 300_000, 10, 300_000, "adaptiveWaitLimitMs");
  const upstreamIdleTimeoutMs = integerOption(options.upstreamIdleTimeoutMs, 90_000, 10, 300_000, "upstreamIdleTimeoutMs");
  const adaptiveProbeCooldownMs = integerOption(options.adaptiveProbeCooldownMs, 600_000, 10, 86_400_000, "adaptiveProbeCooldownMs");
  const adaptiveStreamMinSpanMs = integerOption(options.adaptiveStreamMinSpanMs, 1500, 1, 10_000, "adaptiveStreamMinSpanMs");
  const adaptiveRegistry = createAdaptiveDeliveryRegistry({ state: options.adaptiveDeliveryState,
    probeCooldownMs: adaptiveProbeCooldownMs, onChange: options.onAdaptiveDeliveryStateChange,
    onPersistenceError: () => onEvent({ type: "adaptive_delivery_state_write_failed" }) });
  const toolPreparationGraceMs = integerOption(options.toolPreparationGraceMs, 120_000, 10, 300_000, "toolPreparationGraceMs");
  const bufferedToolPreparationGraceMs = integerOption(options.bufferedToolPreparationGraceMs, 300_000, 10, 300_000, "bufferedToolPreparationGraceMs");
  const bufferedToolIdentityHashes = parseToolDeliveryProfile({ schemaVersion: 1, bufferedToolIdentityHashes: options.bufferedToolIdentityHashes ?? [] }).bufferedToolIdentityHashes;
  const compactionAttemptTimeoutMs = integerOption(options.compactionAttemptTimeoutMs, DEFAULT_COMPACTION_ATTEMPT_TIMEOUT_MS, 10_000, 600_000, "compactionAttemptTimeoutMs");
  const maxBufferedRequestBytes = integerOption(options.maxBufferedRequestBytes, DEFAULT_MAX_BUFFERED_REQUEST_BYTES, 1_024, 256 * 1024 * 1024, "maxBufferedRequestBytes");
  const maxDecodedRequestBytes = integerOption(options.maxDecodedRequestBytes, Math.max(DEFAULT_MAX_DECODED_REQUEST_BYTES, maxBufferedRequestBytes), 1_024, 256 * 1024 * 1024, "maxDecodedRequestBytes");
  const maxTotalRequestBytes = integerOption(options.maxTotalRequestBytes, DEFAULT_MAX_TOTAL_REQUEST_BYTES, 1_024, 512 * 1024 * 1024, "maxTotalRequestBytes");
  const requestInspectionTimeoutMs = integerOption(options.requestInspectionTimeoutMs, 15_000, 10, 60_000, "requestInspectionTimeoutMs");
  const requestInspector = createRequestInspector({ maxDecodedBytes: maxDecodedRequestBytes, concurrency: 1, maxQueued: 16, timeoutMs: requestInspectionTimeoutMs });
  const requestBufferBudget = createRequestBufferBudget(maxTotalRequestBytes);
  const managedRecovery = options.managedRecovery === true;
  const managedRetryBaseMs = integerOption(options.managedRetryBaseMs, 5000, 10, 60_000, "managedRetryBaseMs");
  const maxNetworkRetries = options.maxNetworkRetries;
  if (maxNetworkRetries != null && maxNetworkRetries !== Infinity && !(Number.isSafeInteger(maxNetworkRetries) && maxNetworkRetries >= 1)) {
    throw new RangeError("maxNetworkRetries must be a positive safe integer, Infinity, null, or undefined");
  }
  const largeHttpBodyBytes = integerOption(options.largeHttpBodyBytes, 4 * 1024 * 1024, 1024, 256 * 1024 * 1024, "largeHttpBodyBytes");
  const incrementalTransport = options.incrementalTransport ?? null;
  const incrementalUpstreamUrl = options.incrementalUpstreamUrl ? new URL(options.incrementalUpstreamUrl) : null;
  if (incrementalTransport && (!incrementalUpstreamUrl || !["ws:", "wss:"].includes(incrementalUpstreamUrl.protocol))) {
    throw new Error("Incremental transport requires an explicit ws or wss upstream URL");
  }
  const maxBufferedResponseBytes = integerOption(options.maxBufferedResponseBytes, DEFAULT_MAX_BUFFERED_RESPONSE_BYTES, 1_024, 256 * 1024 * 1024, "maxBufferedResponseBytes");
  const maxConsecutiveAttempts = integerOption(options.maxConsecutiveAttempts, DEFAULT_MAX_CONSECUTIVE_ATTEMPTS, 1, 20, "maxConsecutiveAttempts");
  const consecutiveWaitLimitMs = integerOption(options.consecutiveWaitLimitMs,
    adaptiveWaitLimitMs + Math.max(0, firstLastProgressTimeoutMs - firstProgressTimeoutMs) * Math.min(2, maxConsecutiveAttempts),
    10, 900_000, "consecutiveWaitLimitMs");
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  if (!Array.isArray(retryDelaysMs) || retryDelaysMs.length === 0 || retryDelaysMs.length > 20
    || retryDelaysMs.some(delay => !Number.isSafeInteger(delay) || delay < 0 || delay > 60_000)) {
    throw new Error("retryDelaysMs must contain 1-20 integer delays between 0 and 60000 ms");
  }
  const attemptStateTtlMs = integerOption(options.attemptStateTtlMs, DEFAULT_ATTEMPT_STATE_TTL_MS, 1_000, 24 * 60 * 60_000, "attemptStateTtlMs");
  const instanceToken = options.instanceToken ?? null;
  const observationInstance = instanceToken ?? crypto.randomUUID();
  const onEvent = typeof options.onEvent === "function"
    ? (event) => {
      try {
        options.onEvent(event);
      } catch {
      }
    }
    : () => {};
  const active = new Map();
  const bodyPreparations = new Set();
  const bodyCleanups = new Set();
  const nativeActive = new Map();
  const recentNativeActive = new Map();
  const rememberRecentNativeActive = (operationId, identity) => {
    if (!operationId || !identity) return;
    const cutoff = Date.now() - 60_000;
    for (const [id, entry] of recentNativeActive) {
      if (entry.recordedAt < cutoff) recentNativeActive.delete(id);
    }
    recentNativeActive.delete(operationId);
    recentNativeActive.set(operationId, { identity, recordedAt: Date.now() });
    if (recentNativeActive.size > 128) recentNativeActive.delete(recentNativeActive.keys().next().value);
  };
  const nativeEvent = event => {
    const identity = nativeActive.get(event.operationId) ?? recentNativeActive.get(event.operationId)?.identity;
    if (!identity) return onEvent(event);
    const threadHash = hashIdentity(identity.threadId);
    const turnHash = hashIdentity(identity.turnId);
    onEvent({ ...event, threadHash, turnHash, correlation: correlationQuality(threadHash, turnHash) });
  };
  const internalMemory = createInternalMemoryRequestAuthority({ statePath: options.internalMemoryStatePath,
    stateRoot: options.internalMemoryStatePath === null ? null : options.stateRoot ?? process.env.CODEX_MODEL_STREAM_PROXY_STATE_ROOT,
    maxOperations: options.internalMemoryMaxOperations,
    maxSteps: options.internalMemoryMaxSteps, maxConnections: options.internalMemoryMaxConnections,
    maxPermits: options.internalMemoryMaxPermits, now: options.internalMemoryNow });
  const operationClaims = new Map();
  const attempts = new Map();
  const emptyIdleTurns = new Map();
  const businessProgress = new Map();
  const waitTerminals = new Map();
  const websocketCooldowns = new Map();
  const capacityMemory = createWebSocketCapacityMemory();
  const capacityPayload = payload => {
    if (!payload) return payload;
    return Object.fromEntries(Object.keys(payload).filter(key => key !== "stream" && key !== "stream_options"
      && (key !== "store" || payload.store !== false)).sort().map(key => [key, payload[key]]));
  };
  const websocketCapacity = {
    remember: (threadId, payload, settings) => capacityMemory.remember(threadId, capacityPayload(payload), settings),
    blocked: (threadId, payload, settings) => capacityMemory.blocked(threadId, capacityPayload(payload), settings),
    clear: threadId => capacityMemory.clear(threadId),
  };
  const websocketNow = typeof options.websocketNow === "function" ? options.websocketNow : Date.now;
  const deferWebsocket = (threadId, { capacityBound = false } = {}) => {
    if (capacityBound) return 0;
    const failures = (websocketCooldowns.get(threadId)?.failures ?? 0) + 1;
    const delayMs = [60_000, 300_000, 900_000][Math.min(failures - 1, 2)];
    websocketCooldowns.delete(threadId);
    websocketCooldowns.set(threadId, { failures, retryAt: websocketNow() + delayMs });
    if (websocketCooldowns.size > 2048) websocketCooldowns.delete(websocketCooldowns.keys().next().value);
    return delayMs;
  };
  const operationLedger = managedRecovery || incrementalTransport ? createModelOperationLedger({
    state: options.operationState, onStateChange: options.onOperationStateChange,
    onExpired: expired => onEvent({ type: "operation_ledger_expired_pruned", count: expired.length }),
    maxEntries: options.maxUnresolvedOperations,
  }) : null;
  const recoveryHandoff = createThreadRecoveryHandoff({
    state: options.durableRecoveryState,
    onStateChange: options.onDurableRecoveryStateChange,
    onPersistenceError: diagnostic => onEvent({ type: "recovery_state_persistence_failed", ...diagnostic }),
    maps: { attempts, emptyIdleTurns, businessProgress, waitTerminals },
    active: { values: () => [...active.values(), ...nativeActive.values()].values() },
    operationLedger,
    policy: { upstreamOrigin: upstreamOrigin.origin, attemptStateTtlMs, maxConsecutiveAttempts,
      consecutiveWaitLimitMs, adaptiveWaitLimitMs, operationLedgerSchema: operationLedger ? 1 : null },
  });
  const pendingRecoverySettlements = new Map();
  const persistenceFailure = error => ["MODEL_OPERATION_RECOVERY_STATE_PERSISTENCE_FAILED", "MODEL_OPERATION_STATE_PERSISTENCE_FAILED"].includes(error?.code);
  const flushRecoveryPending = () => {
    try {
      recoveryHandoff.flushPending();
      for (const [key, settle] of pendingRecoverySettlements) {
        settle();
        pendingRecoverySettlements.delete(key);
      }
      if (recoveryHandoff.pending()) throw Object.assign(new Error("MODEL_OPERATION_RECOVERY_STATE_PERSISTENCE_FAILED"), {
        code: "MODEL_OPERATION_RECOVERY_STATE_PERSISTENCE_FAILED", recoveryPersistenceStage: "callback",
        cause: { code: "MODEL_OPERATION_RECOVERY_STATE_CHANGED_DURING_SAVE" } });
    } catch (error) {
      if (!persistenceFailure(error)) throw error;
      onEvent({ type: "recovery_state_pending_admission_rejected", code: error.code, acceptance: "not_sent",
        ...recoveryPersistenceDiagnostics(error) });
      throw Object.assign(error, { recoveryStatePendingAdmission: true, localRequestFailure: true,
        statusCode: 503, httpStatus: 503, errorType: "local_state", requestAccepted: false,
        operationAcceptance: "not_sent", requestTransmissionState: "not_sent" });
    }
  };
  const settleCompletedRecovery = (key, settle) => {
    if (!key) return;
    const preserve = () => operationLedger?.settle(key, { kind: "incomplete",
      policy: { acceptance: "accepted", reasonCode: "MODEL_OPERATION_RECOVERY_STATE_PERSISTENCE_FAILED" } });
    pendingRecoverySettlements.set(key, preserve);
    if (recoveryHandoff.pending()) return;
    try { settle(); pendingRecoverySettlements.delete(key); }
    catch (error) {
      if (!persistenceFailure(error)) throw error;
      onEvent({ type: "completed_recovery_state_pending", acceptance: "accepted", ...recoveryPersistenceDiagnostics(error) });
    }
  };
  const sockets = new Set();
  let draining = false;
  const counters = {
    total: 0,
    guarded: 0,
    passthrough: 0,
    retrySignals: 0,
    syntheticCompletions: 0,
    completed: 0,
    actualCompletions: 0,
    softCompletions: 0,
    failed: 0,
    cancelled: 0,
    compactionInternalRetries: 0,
  };

  const pruneAttempts = () => {
    const cutoff = Date.now() - attemptStateTtlMs;
    for (const [key, state] of attempts) if (state.updatedAt < cutoff) attempts.delete(key);
    for (const [key, state] of emptyIdleTurns) if (state.updatedAt < cutoff) emptyIdleTurns.delete(key);
    for (const [key, state] of businessProgress) if (state.updatedAt < cutoff) businessProgress.delete(key);
    const unresolvedWaitCutoff = Date.now() - Math.max(attemptStateTtlMs, 24 * 60 * 60_000);
    for (const [key, state] of waitTerminals) {
      if (state.updatedAt < cutoff && !["unknown", "accepted"].includes(state.acceptance)) waitTerminals.delete(key);
      else if (state.updatedAt >= 1_577_836_800_000 && state.updatedAt < unresolvedWaitCutoff) waitTerminals.delete(key);
    }
  };
  const recordBusinessProgress = (identity) => {
    const key = attemptKey(identity);
    if (key) businessProgress.set(key, { updatedAt: Date.now() });
    resetEmptyIdleTurns(identity);
  };
  const hasBusinessProgress = (identity) => {
    const key = attemptKey(identity);
    return Boolean(key && businessProgress.has(key));
  };
  const resetEmptyIdleTurns = (identity) => {
    if (identity.threadId) emptyIdleTurns.delete(identity.threadId);
  };
  const recordEmptyIdleTurn = (identity) => {
    if (!identity.threadId || !identity.turnId) return 0;
    const previous = emptyIdleTurns.get(identity.threadId);
    const count = previous?.turnId === identity.turnId ? previous.count : (previous?.count ?? 0) + 1;
    emptyIdleTurns.set(identity.threadId, { count, turnId: identity.turnId,
      terminalTurnId: count >= 3 ? identity.turnId : previous?.terminalTurnId ?? null, updatedAt: Date.now() });
    return count;
  };

  const internalFailure = (response, error) => {
    if (response.destroyed || response.writableEnded) return;
    if (response.headersSent) { response.end(); return; }
    const code = /^INTERNAL_MEMORY_[A-Z_]+$/u.test(error?.code ?? "") ? error.code : "INTERNAL_MEMORY_REQUEST_FAILED";
    response.writeHead(error?.statusCode ?? 503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify({ error: { type: "internal_memory_request_rejected", code,
      message: "The internal memory request could not be authorized or completed." } }));
  };
  const handleInternalMemoryHttp = async (request, response, connectionToken) => {
    const requestId = crypto.randomUUID();
    const lease = requestBufferBudget.lease();
    const requestBody = createRequestBodyOwner(lease, { retainUntilReleased: true });
    const state = { requestId, threadId: null, turnId: null, cancelled: false, currentAbort: null, internalMemory: true,
      inspectionAbort: new AbortController(), recovery: createStreamRecovery(requestId) };
    let context;
    let requestStarted = false;
    let settled = false;
    const settle = outcome => {
      if (!context || settled) return;
      settled = true;
      return internalMemory.settle(context, { ...outcome,
        deliveredExecutableToolDone: Boolean(outcome.deliveredExecutableToolDone || state.internalMemoryToolOutput), requestStarted });
    };
    active.set(requestId, state);
    response.once("close", () => {
      if (response.writableFinished) return;
      state.cancelled = true;
      state.inspectionAbort.abort();
      state.currentAbort?.();
    });
    try {
      const pathname = String(request.url ?? "").split("?")[0];
      if (request.method !== "POST" || !/^\/(?:v1|backend-api\/codex)\/responses(?:\/compact)?$/u.test(pathname)) {
        throw Object.assign(new Error(), { code: "INTERNAL_MEMORY_PATH_MISMATCH", statusCode: 403 });
      }
      if (typeof connectionToken !== "string") throw Object.assign(new Error(), { code: "INTERNAL_MEMORY_AUTHORIZATION_REQUIRED", statusCode: 403 });
      const collectedBody = await collectRequestBody(request, maxBufferedRequestBytes, lease, state.inspectionAbort.signal,
        { idleTimeoutMs: requestInspectionTimeoutMs });
      const inspected = await requestInspector.inspect(collectedBody, request.headers["content-encoding"], {
        signal: state.inspectionAbort.signal, includePayload: true,
      });
      requestBody.assign(prepareLocalNoticeHttpBody(collectedBody, inspected.payload, request.headers["content-encoding"], lease));
      if (!lease.reserve(inspected.decodedBytes)) throw Object.assign(new Error(), { code: "INTERNAL_MEMORY_CAPACITY", statusCode: 503 });
      if (state.cancelled) return;
      context = internalMemory.claim({ connectionToken, socketId: `http:${crypto.createHash("sha256").update(connectionToken).digest("hex")}`, requestPath: pathname,
        payload: inspected.payload, headers: request.headers, payloadSourceMode: "http_inline" });
      state.threadId = context.bindingKey;
      state.turnId = context.nativeTurnId;
      const targetUrl = new URL(pathname, upstreamOrigin);
      const emit = event => onEvent({ ...event, requestId, internalMemory: true });
      counters.guarded += 1;
      requestStarted = true;
      let outcome;
      const compactionRequest = context.kind === "compaction";
      const buffered = compactionRequest && compactionTransport(targetUrl, inspected, request.headers) !== "sampling_sse";
      if (buffered) {
        outcome = await executeBufferedCompactionAttempt({ requestBody, headers: request.headers, method: request.method, targetUrl,
          requestEffectsPossible: true,
          beforeUpstreamRequest: flushRecoveryPending,
          timeoutMs: compactionAttemptTimeoutMs, maxBufferedResponseBytes, requestState: state, onEvent: emit });
      } else {
        outcome = await executeTurnAttempt({ requestBody, downstream: response, headers: request.headers, method: request.method, targetUrl,
          beforeUpstreamRequest: flushRecoveryPending,
          firstProgressTimeoutMs, progressIdleTimeoutMs, reasoningProgressIdleTimeoutMs, toolInputProgressIdleTimeoutMs: progressIdleTimeoutMs,
          compactionAttemptTimeoutMs, toolPreparationGraceMs, bufferedToolIdentityHashes, bufferedToolPreparationGraceMs,
          contextHint: inspected.contextHint, adaptiveRegistry, adaptiveKey: null, adaptiveWaitLimitMs, consecutiveWaitLimitMs,
          uploadAllowanceMs: requestUploadAllowanceMs(requestBody.bytes, uploadAllowanceMsPerMiB, maxUploadAllowanceMs),
          uploadAllowanceMsPerMiB, maxUploadAllowanceMs, compactionRequest, upstreamIdleTimeoutMs, adaptiveStreamMinSpanMs,
          finalAttempt: true, maxBufferedResponseBytes, onEvent: emit, requestState: state, nativeAttempt: 1 });
      }
      const receipt = settle(outcome);
      if (!state.cancelled && !response.destroyed && !response.writableEnded) {
        const status = buffered ? outcome.statusCode : outcome.httpStatus;
        const lostResponse = buffered ? !outcome.failure && status == null
          : outcome.origin === "upstream_transport" || outcome.reason === "STREAM_ENDED_WITHOUT_COMPLETION";
        if (outcome.kind === "completed") {
          if (buffered) writeHeadOnce(response, status ?? 502, outcome.statusMessage, outcome.headers ?? {});
          response.end(buffered ? outcome.body ?? Buffer.alloc(0) : undefined);
        } else if (receipt?.state === "UNKNOWN" && !response.headersSent && outcome.kind === "retryable_failure"
          && lostResponse && !(status >= 400) && outcome.policy?.acceptance !== "rejected") {
          endUnknownMemoryRequest(response);
        } else {
          internalFailure(response, { code: outcome.policy?.acceptance === "rejected"
            ? "INTERNAL_MEMORY_UPSTREAM_REJECTED" : "INTERNAL_MEMORY_UPSTREAM_UNRESOLVED",
            statusCode: status >= 400 ? status : 502 });
        }
      }
      if (outcome.kind === "completed") { counters.completed += 1; counters.actualCompletions += 1; }
      else counters.failed += 1;
    } catch (error) {
      try { settle({ kind: "failed" }); } catch {}
      const diagnostics = internalMemoryClaimRejectionDiagnostics(error?.diagnostics);
      if (diagnostics || typeof error?.code === "string" && error.code.startsWith("INTERNAL_MEMORY_")) {
        onEvent({ type: "internal_memory_http_rejected", requestId, code: error?.code ?? "INTERNAL_MEMORY_REQUEST_FAILED",
          statusCode: error?.statusCode ?? 503, ...(diagnostics ? { diagnostics } : {}) });
      }
      request.resume();
      internalFailure(response, error);
    } finally {
      try { settle({ kind: "cancelled" }); } catch {}
      requestBody.releaseUnused();
      active.delete(requestId);
    }
  };

  const server = http.createServer(async (request, response) => {
    const localAdmissionNonce = request.headers["x-codex-local-admission-nonce"];
    delete request.headers["x-codex-local-admission-nonce"];
    const internalConnectionToken = takeInternalMemoryConnectionHeader(request.headers);
    if (request.method === "GET" && request.url === "/health") {
      pruneAttempts();
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      response.end(JSON.stringify({
        ok: true,
        pid: process.pid,
        instanceToken,
        implementationVersion: IMPLEMENTATION_VERSION,
        localAdmissionProofVersion: 1,
        draining,
        contextControlFunctions: [...CONTEXT_CONTROL_FUNCTION_NAMES],
        activeRequests: active.size + nativeActive.size,
        attemptChains: attempts.size,
        firstProgressTimeoutMs,
        firstLastProgressTimeoutMs,
        rapidRetryMinimumMs,
        fastRetryThresholdMs,
        fastRetryDelayMs,
        retryFirstProgressTimeoutMs,
        uploadAllowanceMsPerMiB,
        maxUploadAllowanceMs,
        progressIdleTimeoutMs,
        reasoningProgressIdleTimeoutMs,
        adaptiveWaitLimitMs,
        consecutiveWaitLimitMs,
        upstreamIdleTimeoutMs,
        adaptiveDelivery: adaptiveRegistry.summary(),
        toolPreparationGraceMs,
        bufferedToolPreparationGraceMs,
        bufferedToolProfileCount: bufferedToolIdentityHashes.length,
        compactionAttemptTimeoutMs,
        maxConsecutiveAttempts,
        maxLocalToolAttempts: Math.min(MAX_LOCAL_TOOL_ATTEMPTS, maxConsecutiveAttempts),
        retryDelaysMs: [...retryDelaysMs],
        maxBufferedRequestBytes,
        maxDecodedRequestBytes,
        requestBuffer: requestBufferBudget.status(),
        requestInspection: requestInspector.status(),
        maxBufferedResponseBytes,
        counters,
      }));
      return;
    }
    if (draining) {
      response.writeHead(503, {
        "content-type": "application/json; charset=utf-8",
        "connection": "close",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({ error: { type: "proxy_draining", message: "Local model stream proxy is draining existing requests." } }));
      return;
    }
    counters.total += 1;
    pruneAttempts();
    let internalDescriptor;
    try { internalDescriptor = classifyInternalMemoryRequest(null, request.headers); }
    catch (error) { request.resume(); internalFailure(response, error); return; }
    if (internalConnectionToken !== undefined || internalDescriptor) {
      await handleInternalMemoryHttp(request, response, internalConnectionToken);
      return;
    }
    const identity = classifyCodexModelRequest(request);
    const key = attemptKey(identity);
    if (managedRecovery && identity.guarded && !key) {
      request.resume();
      response.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: { code: "proxy_operation_identity_required",
        message: "Managed recovery requires a stable thread, turn and request-kind identity." } }));
      return;
    }
    const credentialIdentity = crypto.createHash("sha256")
      .update(String(request.headers.authorization ?? "")).update("\0")
      .update(String(request.headers["chatgpt-account-id"] ?? "")).digest("hex");
    if (identity.guarded && recoveryHandoff.blocked(identity.threadId)) {
      response.writeHead(503, { "content-type": "application/json", "connection": "close" });
      response.end(JSON.stringify({ error: { type: "thread_handoff_pending", message: "This thread is moving to another proxy generation." } }));
      return;
    }
    if (identity.guarded) recoveryHandoff.noteRequest(identity.threadId);
    const requestId = crypto.randomUUID();
    const pathname = String(request.url ?? "").split("?")[0].replace(/\/+$/u, "");
    const endpoint = request.method === "POST" && identity.guarded
      ? /\/responses\/compact$/u.test(pathname) ? "compact" : /\/responses$/u.test(pathname) ? "responses" : "unsupported"
      : "unsupported";
    const observation = createRequestObservation({ emit: options.onModelObservation,
      producerInstance: observationInstance, requestId, endpoint });
    const requestState = { requestId, threadId: identity.threadId, turnId: identity.turnId,
      requestKind: identity.requestKind, recoverySequence: 0, cancelled: false, currentAbort: null,
      operationStartedAt: Date.now(), upstreamAttemptStartedAt: null, lastAttemptElapsedMs: null,
      downstreamFrames: 0, inspectionAbort: new AbortController(), abortDownstream: () => response.destroy() };
    const previousClaim = key ? operationClaims.get(key) : null;
    if (previousClaim && (!incrementalTransport || identity.requestKind !== "turn")) {
      request.resume();
      response.writeHead(409, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: { code: "proxy_operation_in_progress",
        message: "This operation already has an active request. No duplicate upstream request was started." } }));
      observation?.ended("failed");
      return;
    }
    let resolveClaimReady;
    let resolveClaimDone;
    const claim = { requestId, state: requestState, credentialIdentity, input: null,
      ready: new Promise(resolve => { resolveClaimReady = resolve; }),
      done: new Promise(resolve => { resolveClaimDone = resolve; }) };
    if (key && !previousClaim) operationClaims.set(key, claim);
    let compactionDeadlineAt = identity.requestKind === "compaction" ? Date.now() + compactionAttemptTimeoutMs : null;
    let compactionPreparationTimer = null;
    let recoveryKeepaliveTimer = null;
    const markDownstreamCancelled = () => {
      if (!requestState.cancelled) requestState.cancellation = {
        cancellationScope: "request", cancellationOrigin: "downstream_connection",
      };
      requestState.cancelled = true;
    };
    const stopResponseKeepalive = () => {
      clearInterval(recoveryKeepaliveTimer);
      recoveryKeepaliveTimer = null;
    };
    const bodyLease = requestBufferBudget.lease();
    let requestBody = createRequestBodyOwner(bodyLease, { retainUntilReleased: managedRecovery || Boolean(incrementalTransport) });
    requestState.recovery = createStreamRecovery(requestId);
    active.set(requestId, requestState);
    const threadHash = hashIdentity(identity.threadId);
    const turnHash = hashIdentity(identity.turnId);
    const emit = (event) => onEvent({
      at: new Date().toISOString(),
      requestId,
      requestKind: identity.requestKind,
      threadHash,
      turnHash,
      correlation: correlationQuality(threadHash, turnHash),
      ...event,
    });
    emit({
      type: "request_observed",
      method: request.method,
      path: requestPathForLog(request.url),
      guarded: identity.guarded,
      headerState: summarizeRequestHeaders(request.headers),
    });
    const rememberAttemptFailure = (failures, startedAt, details = {}) => {
      if (!key) return;
      const previous = attempts.get(key);
      const progressRetryProbeUsed = Boolean(previous?.progressRetryProbeUsed || details.progressRetryProbeUsed);
      const firstProgressRetryProbeUsed = Boolean(previous?.firstProgressRetryProbeUsed || details.firstProgressRetryProbeUsed);
      attempts.set(key, {
        failures: Math.max(previous?.failures ?? 0, failures),
        startedAt: previous?.startedAt ?? startedAt,
        updatedAt: Date.now(),
        replayUnsafe: Boolean(previous?.replayUnsafe || details.replayUnsafe),
        ...mergeRequestWaitState(previous, details),
        progressIdentityState: mergeRequestProgressState(previous?.progressIdentityState, details.progressIdentityState),
        progressRetryProbeUsed,
        progressRetryProbePending: !progressRetryProbeUsed && Boolean(details.progressRetryProbePending || previous?.progressRetryProbePending),
        firstProgressRetryProbeUsed,
        firstProgressRetryProbePending: !firstProgressRetryProbeUsed
          && Boolean(details.firstProgressRetryProbePending || previous?.firstProgressRetryProbePending),
      });
    };
    const finishTerminalFailure = (notice, eventType, details = {}, headers = {}) => {
      stopResponseKeepalive();
      observation?.ended("failed");
      const omitNotice = details.noticeAlreadyDelivered === true || QUIET_HTTP_REJECTION_STATUSES.has(details.quietHttpRejectionStatus);
      const compactionFailure = identity.requestKind === "compaction" || requestState.compactionObserved;
      const hardFailure = evaluateStopOrReconciliationBoundary({
        requiresRealCompaction: compactionFailure || details.hardFailure }).terminalPresentation === "non_success";
      const canCountEmptyIdle = !hardFailure && identity.requestKind === "turn" && Boolean(key)
        && !["safety_policy", "safety", "local_state"].includes(details.category);
      const emptyIdleCount = canCountEmptyIdle && !hasBusinessProgress(identity) ? recordEmptyIdleTurn(identity) : 0;
      const repeatedEmptyIdle = emptyIdleCount >= 3;
      const baseCode = repeatedEmptyIdle ? "proxy_repeated_empty_idle" : details.code ?? details.reason ?? "proxy_request_failed";
      const code = compactionFailure && !/compaction/iu.test(baseCode)
        ? `proxy_compaction_${baseCode}` : baseCode;
      const message = !omitNotice && repeatedEmptyIdle && details.code !== code && details.reason !== code
        ? `${notice}\n连续三个回合没有模型文本或已完成的工具工作，本回合已停止自动继续。` : notice;
      ensureSseHead(response, headers);
      if (key && !details.localRejection) waitTerminals.set(key, { notice: omitNotice ? undefined : message, reason: code,
        category: details.category, acceptance: details.acceptance, credentialIdentity, hardFailure, updatedAt: Date.now(),
        ...(omitNotice ? { quietHttpRejectionStatus: details.quietHttpRejectionStatus } : {}) });
      const reportedTools = requestState.publishedNotice;
      const rememberNotice = !hardFailure && !omitNotice && eventType === "request_acceptance_unresolved"
        && reportedTools && requestState.presentation?.toolNotice;
      const onNotice = rememberNotice ? noticeItem => response.once("finish",
        () => rememberNotice({ ...reportedTools, noticeItem })) : undefined;
      response.end(hardFailure ? requestState.recovery.fail(code, message)
        : requestState.recovery.finish(message, requestState.terminalFailureEvent, { omitNotice, onNotice }));
      if (hardFailure) counters.failed += 1;
      else {
        counters.syntheticCompletions += 1;
        counters.softCompletions += 1;
      }
      emit({ type: repeatedEmptyIdle ? "empty_idle_terminal_failure" : eventType, emptyIdleCount, hardFailure, ...details });
      if (!key) emit({ type: "untracked_identity_terminal_failure", reason: details.reason ?? null });
      return { hardFailure, emptyIdleCount };
    };
    const finishAdaptiveWait = (reason, headers = {}) => {
      if (key) attempts.delete(key);
      const notice = reason === "ADAPTIVE_WAIT_LIMIT"
        ? `\n\n本次模型请求已达到${Math.ceil(adaptiveWaitLimitMs / 1000)}秒等待上限，已停止自动重试。`
        : "\n\n上游连接长时间未发送任何有效事件，本轮无法安全自动重试，已停止，请核对已有输出后继续。";
      if (key) waitTerminals.set(key, { notice, reason, updatedAt: Date.now() });
      finishTerminalFailure(notice, "adaptive_wait_stopped", { reason, category: "wait_budget" }, headers);
    };
    const recoveryState = state => {
      const now = Date.now();
      requestState.recoverySequence += 1;
      requestState.recoveryWait = { ...state,
        operationElapsedMs: Math.max(0, now - requestState.operationStartedAt),
        ...(requestState.upstreamAttemptStartedAt !== null
          ? { attemptElapsedMs: Math.max(0, now - requestState.upstreamAttemptStartedAt) }
          : requestState.lastAttemptElapsedMs !== null ? { attemptElapsedMs: requestState.lastAttemptElapsedMs } : {}),
        sequence: requestState.recoverySequence };
      const event = { type: "model_recovery_state", requestId, threadId: identity.threadId, turnId: identity.turnId,
        requestKind: identity.requestKind, ...requestState.recoveryWait };
      emit(event);
      try { options.onRecoveryState?.(event); } catch { emit({ type: "recovery_state_observer_failed" }); }
    };
    const recordUpstreamAttemptFinished = (outcome, { serverAttempt, nativeAttempt, transport }) => {
      requestState.lastAttemptElapsedMs = outcome.elapsedMs;
      requestState.upstreamAttemptStartedAt = null;
      emit({ type: "upstream_attempt_finished", serverAttempt, nativeAttempt, transport,
        kind: outcome.kind, phase: outcome.phase ?? null, endCause: outcome.endCause ?? null,
        reason: outcome.kind === "completed" ? null : outcome.policy?.reasonCode ?? outcome.reason ?? "unknown_failure",
        category: outcome.policy?.category ?? null, acceptance: outcome.policy?.acceptance ?? null,
        httpStatusCode: outcome.httpStatus ?? outcome.statusCode ?? outcome.failureDiagnostics?.statusCode ?? null,
        failureDiagnostics: outcome.failureDiagnostics, requestTransmissionState: outcome.requestTransmissionState,
        elapsedMs: outcome.elapsedMs, frames: outcome.frames ?? 0, progressObserved: outcome.progressObserved ?? false,
        terminalOutcome: outcome.policy?.terminalOutcome ?? null });
    };
    const recordUpstreamAttemptStarted = (serverAttempt, nativeAttempt, transport) => {
      requestState.upstreamAttemptStartedAt = Date.now();
      requestState.lastAttemptElapsedMs = null;
      emit({ type: "upstream_attempt_started", serverAttempt, nativeAttempt, transport });
      if (serverAttempt > 1) recoveryState({ ...requestState.recoveryWait, phase: "retrying", attemptStarted: true,
        serverAttempt, nextServerAttempt: serverAttempt, nativeAttempt, transport: transport === "websocket" ? "ws" : transport,
        retryAction: transport === "http" ? "retry" : requestState.recoveryWait?.retryAction ?? "retry",
        attemptStartedAt: requestState.upstreamAttemptStartedAt, willRetry: true, canContinueHttp: false });
    };
    requestState.onBusinessProgress = progress => {
      if (!["waiting", "retrying"].includes(requestState.recoveryWait?.phase)) return;
      recoveryState({ ...requestState.recoveryWait, phase: "resumed", willRetry: false,
        canContinueHttp: false, ...progress });
    };
    const isKeepaliveWritable = socket => Boolean(socket)
      && socket === requestState.wsResponseSocket && response.socket === socket
      && !requestState.cancelled && !response.destroyed && !response.writableEnded
      && !socket.destroyed && socket.writable && !response.writableNeedDrain && !socket.writableNeedDrain;
    const isKeepaliveQueueEmpty = socket => response.writableLength === 0 && socket.writableLength === 0;
    const writeRecoveryKeepalive = () => {
      if (requestState.cancelled || response.destroyed || response.writableEnded) {
        stopResponseKeepalive();
        return;
      }
      const socket = requestState.wsResponseSocket;
      const trackKeepalive = Boolean(socket) && !requestState.keepaliveAccountingDirty;
      if (response.writableNeedDrain || response.socket?.writableNeedDrain) {
        if (trackKeepalive) requestState.keepaliveAccountingDirty = true;
        return;
      }
      let before;
      if (trackKeepalive) {
        if (!isKeepaliveWritable(socket) || !isKeepaliveQueueEmpty(socket) || requestState.keepaliveAccountingPending) {
          requestState.keepaliveAccountingDirty = true;
        } else {
          before = socket.bytesWritten;
          if (!Number.isSafeInteger(before) || before !== requestState.wsResponseHeadBytes + requestState.wsResponseKeepaliveBytes) {
            requestState.keepaliveAccountingDirty = true;
          }
        }
      }
      const written = response.write('event: ping\ndata: {"type":"ping"}\n\n');
      if (!trackKeepalive || requestState.keepaliveAccountingDirty) return;
      const after = socket.bytesWritten;
      if (!written || !isKeepaliveWritable(socket) || !Number.isSafeInteger(after) || after <= before) {
        requestState.keepaliveAccountingDirty = true;
        return;
      }
      if (isKeepaliveQueueEmpty(socket)) {
        requestState.wsResponseKeepaliveBytes += after - before;
        return;
      }
      requestState.keepaliveAccountingPending = true;
      process.nextTick(() => {
        requestState.keepaliveAccountingPending = false;
        if (requestState.keepaliveAccountingDirty) return;
        if (!isKeepaliveWritable(socket) || !isKeepaliveQueueEmpty(socket) || socket.bytesWritten !== after) {
          requestState.keepaliveAccountingDirty = true;
          return;
        }
        requestState.wsResponseKeepaliveBytes += after - before;
      });
    };
    const startResponseKeepalive = () => {
      if (recoveryKeepaliveTimer || requestState.cancelled || response.destroyed || response.writableEnded) return;
      writeRecoveryKeepalive();
      recoveryKeepaliveTimer = setInterval(writeRecoveryKeepalive,
        Math.max(100, Math.min(1000, options.heartbeatIntervalMs ?? 1000)));
      recoveryKeepaliveTimer.unref?.();
    };
    const waitForRecovery = async ({ delayMs, reason, acceptance, canContinueHttp = false,
      retryNumber = 0, httpStatusCode = null, streamKeepalive = true, waitContext = null,
      serverAttempt = null, nativeAttempt = null, transport = null, failureDiagnostics = null,
      category = null, retryAction = "retry" }) => {
      const state = { phase: "waiting", reason, acceptance, canContinueHttp, retryNumber,
        willRetry: delayMs !== null, startedAt: Date.now(),
        ...(CAPACITY_CODES.has(reason) && delayMs > 0 ? { retryAfterMs: delayMs } : {}),
        waitContext, serverAttempt, nativeAttempt, transport: transport === "websocket" ? "ws" : transport,
        failureDiagnostics, category, retryAction, attemptStarted: false,
        nextServerAttempt: Number.isSafeInteger(serverAttempt) && serverAttempt > 0 ? serverAttempt + 1 : null,
        httpStatusCode: Number.isInteger(httpStatusCode) && httpStatusCode >= 100 && httpStatusCode <= 599
          ? httpStatusCode : null };
      recoveryState(state);
      if (streamKeepalive) ensureSseHead(response);
      if (streamKeepalive) startResponseKeepalive();
      const action = await waitForRecoveryAction(delayMs, requestState, { canContinueHttp,
        keepaliveIntervalMs: Math.max(100, Math.min(1000, options.heartbeatIntervalMs ?? 1000)),
        onKeepalive: () => {
          if (response.destroyed || response.writableEnded) {
            markDownstreamCancelled();
            return;
          }
          if (streamKeepalive && !recoveryKeepaliveTimer) writeRecoveryKeepalive();
        },
      });
      recoveryState({ ...state, retryAfterMs: undefined, phase: action === "cancel" ? "stopped" : "retrying", willRetry: action !== "cancel",
        ...(action === "cancel" ? requestState.cancellation : {}) });
      return action;
    };
    const finish = () => {
      observation?.ended(requestState.cancelled ? "cancelled" : "ended_unknown");
      clearTimeout(compactionPreparationTimer);
      stopResponseKeepalive();
      requestState.wsResponseSocket = null;
      const cleanup = requestBody.releaseUnused();
      if (cleanup?.then) {
        const pending = Promise.resolve(cleanup).catch(() => emit({ type: "request_body_cleanup_failed" }));
        bodyCleanups.add(pending);
        void pending.finally(() => bodyCleanups.delete(pending));
      }
      active.delete(requestId);
      if (key && operationClaims.get(key) === claim) operationClaims.delete(key);
      resolveClaimReady();
      resolveClaimDone();
    };
    response.once("close", () => {
      stopResponseKeepalive();
      if (response.writableFinished) return;
      markDownstreamCancelled();
      requestState.inspectionAbort.abort();
      requestState.currentAbort?.();
      counters.cancelled += 1;
      emit({
        type: "downstream_cancelled",
        ...requestState.cancellation,
        closeTrigger: "response_close",
        responseWritableEnded: response.writableEnded,
        responseDestroyed: response.destroyed,
        responseHeadersSent: response.headersSent,
        requestAborted: request.aborted,
        requestComplete: request.complete,
      });
      if (!identity.guarded || request.method !== "POST") finish();
    });
    let targetUrl;
    let requestPreparationComplete = false;
    try {
      targetUrl = new URL(request.url ?? "/", upstreamOrigin);
      if (targetUrl.origin !== upstreamOrigin.origin) throw new Error("Model request URL must use the configured upstream origin.");
    } catch {
      response.writeHead(400, { "content-type": "application/json", "connection": "close" });
      response.end(JSON.stringify({ error: { type: "invalid_proxy_url", message: "Invalid model request URL." } }));
      observation?.ended("failed");
      finish();
      return;
    }
    if (!identity.guarded || request.method !== "POST") {
      if (request.method === "POST") {
        try {
          requestBody.assign(await collectRequestBody(request, maxBufferedRequestBytes, bodyLease, requestState.inspectionAbort.signal,
            { idleTimeoutMs: requestInspectionTimeoutMs }));
          const inspected = await requestInspector.inspect(requestBody.body, request.headers["content-encoding"], {
            signal: requestState.inspectionAbort.signal, includePayload: true,
          });
          if (classifyInternalMemoryRequest(inspected.payload, request.headers)
            || /\/responses(?:\/compact)?\/?$/u.test(targetUrl.pathname) && !["turn", "compaction", "prewarm"].includes(identity.requestKind)) {
            throw Object.assign(new Error(), { code: "INTERNAL_MEMORY_AUTHORIZATION_REQUIRED", statusCode: 403 });
          }
          if (!requestState.cancelled) {
            const body = /\/responses(?:\/compact)?\/?$/u.test(targetUrl.pathname)
              ? prepareLocalNoticeHttpBody(requestBody.body, inspected.payload, request.headers["content-encoding"], bodyLease)
              : requestBody.body;
            if (/\/responses(?:\/compact)?\/?$/u.test(targetUrl.pathname)) flushRecoveryPending();
            forwardPassthrough(request, response, targetUrl, emit, body, body !== requestBody.body ? body.length : null);
          }
        } catch (error) {
          if (["invalid_json", "invalid_json_object"].includes(error.code) && requestBody.body
            && !/\/responses(?:\/compact)?\/?$/u.test(targetUrl.pathname)) {
            forwardPassthrough(request, response, targetUrl, emit, requestBody.body);
          } else { request.resume(); internalFailure(response, error); }
        }
        response.once("finish", finish);
        if (response.writableFinished || response.destroyed) finish();
        return;
      }
      counters.passthrough += 1;
      emit({ type: "passthrough", reason: !identity.guarded ? "request_kind" : "method" });
      observation?.unsupported();
      forwardPassthrough(request, response, targetUrl, emit);
      response.once("finish", finish);
      return;
    }

    try {
      if (compactionDeadlineAt !== null) {
        compactionPreparationTimer = setTimeout(() => {
          requestState.compactionPreparationTimedOut = true;
          requestState.inspectionAbort.abort();
        }, Math.max(0, compactionDeadlineAt - Date.now()));
      }
      const preparation = prepareRequestBodySource(request, { lease: bodyLease, inspector: requestInspector,
        contentEncoding: request.headers["content-encoding"], signal: requestState.inspectionAbort.signal,
        maxBufferedRequestBytes, retainUntilReleased: managedRecovery || Boolean(incrementalTransport),
        idleTimeoutMs: requestInspectionTimeoutMs });
      bodyPreparations.add(preparation);
      let prepared;
      try { prepared = await preparation; }
      finally { bodyPreparations.delete(preparation); }
      requestBody = prepared.requestBody;
      const inspected = prepared.inspected;
      const requestEffectsPossible = requestMayRunExternalEffects(inspected.payload, { sourceDocument: inspected.sourceDocument });
      if (prepared.sourceBased) request.headers["content-encoding"] = prepared.contentEncoding;
      if (prepared.sourceBased) emit({ type: "request_body_source_ready", encodedBytes: requestBody.bytes,
        decodedBytes: inspected.decodedBytes, nodeCount: inspected.nodeCount,
        materializationEstimateBytes: prepared.materializationEstimateBytes });
      if (classifyInternalMemoryRequest(inspected.payload, request.headers)) {
        throw Object.assign(new Error(), { code: "INTERNAL_MEMORY_AUTHORIZATION_REQUIRED", statusCode: 403 });
      }
      if (!incrementalTransport && !managedRecovery && !prepared.sourceBased) delete inspected.payload;
      requestPreparationComplete = true;
      clearTimeout(compactionPreparationTimer);
      if (requestState.cancelled) return;
      claim.input = steerClaimInput(inspected.payload);
      resolveClaimReady();
      for (let owner = key ? operationClaims.get(key) : null; owner && owner !== claim; owner = operationClaims.get(key)) {
        await owner.ready;
        if (requestState.cancelled) return;
        if (operationClaims.get(key) !== owner) continue;
        if (owner.state.cancelled) { await owner.done; continue; }
        if (owner.credentialIdentity !== credentialIdentity || !await extendsSteerClaim(owner.input, claim.input)) {
          response.writeHead(409, { "content-type": "application/json; charset=utf-8" });
          response.end(JSON.stringify({ error: { code: "proxy_operation_in_progress",
            message: "This operation already has an active request. No duplicate upstream request was started." } }));
          return;
        }
        emit({ type: "native_steer_claim_successor", previousRequestId: owner.requestId,
          previousInputItems: owner.input.hashes.length, incomingInputItems: claim.input.hashes.length });
        owner.state.cancelled = true;
        owner.state.inspectionAbort.abort();
        owner.state.currentAbort?.();
        owner.state.abortDownstream();
        await owner.done;
        if (requestState.cancelled) return;
      }
      if (key) operationClaims.set(key, claim);
      const compactionRemainingMs = compactionDeadlineAt === null ? compactionAttemptTimeoutMs : Math.max(0, compactionDeadlineAt - Date.now());
      if (compactionDeadlineAt !== null && compactionRemainingMs === 0) throw Object.assign(new Error("Compaction classification budget exhausted"), { code: "COMPACTION_CONTROL_TIMEOUT" });
      observation?.parsed(inspected.modelInvalid ? { invalid: true } : inspected.model);
      emit({ type: "request_body_inspected", encodedBytes: requestBody.bytes, decodedBytes: inspected.decodedBytes,
        contentEncoding: inspected.contentEncoding, decodedLimit: maxDecodedRequestBytes });
      counters.guarded += 1;
      const contextHint = inspected.contextHint;
      if (key && waitTerminals.get(key)?.category === "authentication"
        && waitTerminals.get(key).acceptance === "rejected"
        && waitTerminals.get(key).credentialIdentity !== credentialIdentity) {
        waitTerminals.delete(key);
        attempts.delete(key);
      }
      flushRecoveryPending();
      const protectedOperation = key && operationLedger?.get(key);
      if (key) await operationLedger?.prepareSource(key, inspected.payload, attemptKey({ ...identity, requestKind: "turn" }));
      const continuingOperation = protectedOperation && operationLedger.canContinue(key, inspected.payload);
      if (continuingOperation) { waitTerminals.delete(key); attempts.delete(key); }
      if (key && waitTerminals.has(key) && !protectedOperation) {
        const terminal = waitTerminals.get(key);
        if (identity.requestKind === "compaction" && terminal.httpFailure) {
          response.writeHead(terminal.httpFailure.statusCode, { "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store", ...terminal.httpFailure.headers });
          response.end(JSON.stringify({ error: terminal.httpFailure.error }));
          return;
        }
        finishTerminalFailure(terminal.notice, "adaptive_wait_terminal_replayed", terminal);
        return;
      }
      if (protectedOperation && !continuingOperation) {
        const code = "proxy_operation_recovery_protected";
        const notice = "上游结果尚未核实，先前请求的恢复记录已保留。本回合已结束，未重复提交；后续新回合仍可继续。";
        recoveryState({ phase: "failed", reason: code, acceptance: protectedOperation.acceptance,
          category: "acceptance_unknown", willRetry: false, canContinueHttp: false });
        if (identity.requestKind === "compaction" && compactionTransport(targetUrl, inspected, request.headers) !== "sampling_sse") {
          replyPendingCompaction(response, protectedOperation.acceptance);
          return;
        }
        finishTerminalFailure(notice, "request_acceptance_unresolved", {
          noticeAlreadyDelivered: operationLedger.hasPresentedToolNotice(key, inspected.payload),
          code, reason: protectedOperation.reason, acceptance: protectedOperation.acceptance, category: "acceptance_unknown",
        });
        return;
      }
      emit({ type: "request_phase_observed", ...contextHint });
      if (identity.requestKind === "compaction" && identity.threadId) {
        incrementalTransport?.invalidate(identity.threadId, "compaction");
      }
      const transport = identity.requestKind === "compaction"
        ? compactionTransport(targetUrl, inspected, request.headers)
        : "sampling_sse";

      if (identity.requestKind === "compaction" && transport !== "sampling_sse") {
        emit({ type: "compaction_attempt_started", internalAttempt: 1, timeoutMs: compactionRemainingMs, classifiedTimeoutMs: compactionAttemptTimeoutMs });
        let outcome;
        let compactionRetryNumber = 0;
        let invalidCompactionAttempts = 0;
        for (;;) {
          if (key) await operationLedger?.prepareSource(key, inspected.payload, attemptKey({ ...identity, requestKind: "turn" }));
          flushRecoveryPending();
          if (key) operationLedger?.begin(key, inspected.payload);
          const compactionTicket = key
            ? operationLedger?.captureCompaction(attemptKey({ ...identity, requestKind: "turn" }), key, inspected.payload) : null;
          let compactionTerminal = null;
          const serverAttempt = compactionRetryNumber + 1;
          compactionDeadlineAt = Date.now() + compactionAttemptTimeoutMs;
          recordUpstreamAttemptStarted(serverAttempt, null, "http");
          outcome = await executeBufferedCompactionAttempt({
          beforeUpstreamRequest: flushRecoveryPending,
          requestEffectsPossible,
          requestBody,
          headers: request.headers,
          method: request.method,
          targetUrl,
          timeoutMs: Math.max(1, compactionDeadlineAt - Date.now()),
          maxBufferedResponseBytes,
          requestState,
          observation,
          onEvent: emit,
          onCompletedEvent: compactionTicket ? event => { compactionTerminal = event; } : undefined,
          });
          recordUpstreamAttemptFinished(outcome, { serverAttempt, nativeAttempt: null, transport: "http" });
          if (key && compactionTicket) {
            if (operationLedger?.settleCompaction(compactionTicket, key, outcome, compactionTerminal)) {
              emit({ type: "compaction_continuity_recorded" });
            }
          } else if (key) operationLedger?.settle(key, outcome);
          const invalidFrame = isDirtyModelConnectionFault(outcome.reason);
          if (invalidFrame) invalidCompactionAttempts += 1;
          if (!evaluateStopOrReconciliationBoundary({ completed: outcome.kind === "completed",
            existingProtection: outcome.requiresReconciliation, cancelled: requestState.cancelled,
            retryable: managedRecovery && outcome.policy?.retryable, retryExhausted: invalidCompactionAttempts >= 3 }).canRetry) break;
          compactionRetryNumber += 1;
          const delayMs = Math.min(60_000, managedRetryBaseMs * 2 ** Math.min(6, compactionRetryNumber - 1));
          const action = await waitForRecovery({ delayMs, reason: outcome.policy.reasonCode,
            acceptance: outcome.policy.acceptance, httpStatusCode: outcome.statusCode,
            retryNumber: compactionRetryNumber, canContinueHttp: true, streamKeepalive: false,
            serverAttempt, transport: "http", failureDiagnostics: outcome.failureDiagnostics,
            category: outcome.policy.category, retryAction: "retry" });
          if (action === "cancel" || requestState.cancelled) return;
          requestBody.approveReplay();
        }
        emit({ type: "compaction_attempt_finished", internalAttempt: 1, kind: outcome.kind, reason: outcome.reason ?? null });
        if (requestState.cancelled || outcome?.kind === "cancelled") return;
        if (outcome.failure?.safetyPolicy) {
          if (key) attempts.delete(key);
          response.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          response.end(JSON.stringify({ error: { type: "safety_policy", code: outcome.failure.code, message: safetyPolicyNotice(outcome.failure) } }));
          counters.failed += 1;
          emit({ type: "safety_policy_terminal_failure", category: "safety_policy", code: outcome.failure.code });
          return;
        }
        if (outcome.requiresReconciliation) {
          replyPendingCompaction(response, outcome.policy?.acceptance);
          counters.failed += 1;
          emit({ type: "compaction_result_unconfirmed", acceptance: outcome.policy?.acceptance, reason: outcome.reason });
          return;
        }
        const preserveUpstreamError = outcome?.kind === "permanent_failure"
          || ["authentication", "quota", "safety", "permanent", "payload_too_large"].includes(outcome.policy?.category);
        if (outcome?.kind === "completed") {
          writeHeadOnce(response, outcome.statusCode ?? 502, outcome.statusMessage, outcome.headers ?? {});
          response.end(outcome.body ?? Buffer.alloc(0));
          counters.completed += 1;
          counters.actualCompletions += 1;
          return;
        }
        if (preserveUpstreamError) {
          const statusCode = outcome.statusCode >= 400 ? outcome.statusCode
            : outcome.policy.category === "authentication" ? 401 : outcome.policy.category === "quota" ? 429 : 400;
          const message = outcome.policy.category === "authentication" ? "压缩请求认证失败，请刷新认证后再试。"
            : outcome.policy.category === "quota" ? USAGE_LIMIT_NOTICE
              : "这次压缩没有完成，原有上下文未替换。";
          const headers = statusCode === 401 && /^Bearer\b/iu.test(outcome.headers?.["www-authenticate"] ?? "")
            ? { "www-authenticate": "Bearer" } : {};
          const error = { code: outcome.policy.reasonCode, type: outcome.policy.reasonCode, message };
          if (key) waitTerminals.set(key, { notice: message,
            reason: outcome.policy.reasonCode, category: outcome.policy.category, acceptance: outcome.policy.acceptance,
            credentialIdentity, updatedAt: Date.now(), httpFailure: { statusCode, headers, error } });
          response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
          response.end(JSON.stringify({ error }));
          counters.failed += 1;
          return;
        }
        response.writeHead(502, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "connection": "close",
        });
        response.end(JSON.stringify({
          error: {
            type: "upstream_retryable_failure",
            code: outcome?.reason ?? "COMPACTION_UPSTREAM_FAILURE",
            message: "The upstream compact request failed before producing a valid JSON result.",
          },
        }));
        counters.failed += 1;
        counters.retrySignals += 1;
        emit({ type: "compaction_retryable_http_failure", reason: outcome?.reason ?? "UNKNOWN" });
        return;
      }

      const prior = key ? attempts.get(key) : null;
      const serverWaitLimitMs = Math.min(adaptiveWaitLimitMs, consecutiveWaitLimitMs);
      const chainStartedAt = prior?.startedAt ?? Date.now();
      requestState.operationStartedAt = chainStartedAt;
      const attemptNumber = key ? (prior?.failures ?? 0) + 1 : null;
      const finalAttempt = Boolean(key && attemptNumber >= maxConsecutiveAttempts);
      const compactionRequest = identity.requestKind === "compaction";
      const firstProgressRetryProbe = Boolean(!compactionRequest && key && prior?.firstProgressRetryProbePending
        && !prior.firstProgressRetryProbeUsed && !prior.replayUnsafe);
      const ordinaryFirstProgressTimeoutMs = !compactionRequest && key && (attemptNumber === 1 || finalAttempt)
        ? Math.max(firstProgressTimeoutMs, firstLastProgressTimeoutMs) : firstProgressTimeoutMs;
      const attemptFirstProgressTimeoutMs = firstProgressRetryProbe
        ? Math.max(ordinaryFirstProgressTimeoutMs, retryFirstProgressTimeoutMs) : ordinaryFirstProgressTimeoutMs;
      const uploadAllowanceMs = compactionRequest ? 0
        : requestUploadAllowanceMs(requestBody.bytes, uploadAllowanceMsPerMiB, maxUploadAllowanceMs);
      const progressRetryProbe = Boolean(key && prior?.progressRetryProbePending && !prior?.progressRetryProbeUsed);
      const attemptToolInputProgressIdleTimeoutMs = progressRetryProbe
        ? Math.max(progressIdleTimeoutMs, retryProgressIdleTimeoutMs)
        : progressIdleTimeoutMs;
      if (progressRetryProbe || firstProgressRetryProbe) {
        attempts.set(key, { ...prior,
          ...(progressRetryProbe ? { progressRetryProbePending: false, progressRetryProbeUsed: true } : {}),
          ...(firstProgressRetryProbe ? { firstProgressRetryProbePending: false, firstProgressRetryProbeUsed: true } : {}),
          updatedAt: Date.now() });
      }
      emit({ type: "turn_attempt_started", attemptNumber, maxConsecutiveAttempts, finalAttempt, untrackedIdentity: !key,
        firstProgressTimeoutMs: attemptFirstProgressTimeoutMs, uploadAllowanceMs,
        firstProgressDeadlineMs: compactionRequest ? compactionAttemptTimeoutMs : uploadAllowanceMs + attemptFirstProgressTimeoutMs,
        firstProgressRetryProbe, waitBudgetRemainingMs: compactionRequest ? null
          : Math.max(0, serverWaitLimitMs - (prior?.waitBudgetSpentMs ?? 0)),
        progressIdleTimeoutMs,
        reasoningProgressIdleTimeoutMs,
        toolInputProgressIdleTimeoutMs: attemptToolInputProgressIdleTimeoutMs, progressRetryProbe });
      let outcome;
      let managedRetryNumber = 0;
      let capacityRetries = 0;
      let observedLocalToolForStaging = false;
      let retriedStagedLocalTool = false;
      let serverAttempt = 0;
      let websocketAttempts = 0;
      let invalidResponseAttempts = 0;
      let chainWaitState = prior ?? {};
      const ordinaryGeneratingRequest = identity.requestKind === "turn" && !compactionRequest
        && !hasRequestCompactionTrigger(inspected.payload) && inspected.payload?.generate !== false;
      const coordinatedCapacityRetry = managedRecovery && options.coordinatedCapacityRetry === true
        && Boolean(key) && ordinaryGeneratingRequest;
      const stageLocalHttpTools = managedRecovery && Boolean(key) && ordinaryGeneratingRequest && !prior?.replayUnsafe
        && !requestEffectsPossible && !prepared.sourceBased && hasOnlyLocalHttpTools(inspected.payload);
      const httpHandoffDeclarations = managedRecovery && key && ordinaryGeneratingRequest && !prior?.replayUnsafe
        && !requestEffectsPossible && operationLedger && typeof options.onOperationStateChange === "function"
        ? httpToolHandoffDeclarations(inspected.payload) : null;
      const fullCapacityPayload = ordinaryGeneratingRequest && inspected.payload?.previous_response_id == null
        && !requestEffectsPossible ? inspected.payload : null;
      const capacityBlocked = !prepared.sourceBased && fullCapacityPayload && await websocketCapacity.blocked(identity.threadId, fullCapacityPayload,
        { signal: requestState.inspectionAbort.signal });
      let forceHttp = prepared.sourceBased || capacityBlocked
        || (websocketCooldowns.get(identity.threadId)?.retryAt ?? 0) > websocketNow();
      let approvedFallback = false;
      let compatibilityHttpFallback = false;
      for (;;) {
        if (key) await operationLedger?.prepareSource(key, inspected.payload, attemptKey({ ...identity, requestKind: "turn" }));
        if (retriedStagedLocalTool && (requestState.cancelled || response.destroyed || response.writableEnded)) return;
        flushRecoveryPending();
        requestState.publishedNotice = null;
        if (key) requestState.presentation = operationLedger?.begin(key, inspected.payload);
        const compactionTicket = key
          ? operationLedger?.captureCompaction(attemptKey({ ...identity, requestKind: "turn" }), key, inspected.payload) : null;
        let compactionTerminal = null;
        const websocketHeaders = { ...request.headers,
          "openai-beta": [request.headers["openai-beta"], "responses_websockets=2026-02-06"].filter(Boolean).join(", "),
          originator: request.headers.originator ?? "codex_cli_rs",
        };
        const upstreamClient = incrementalTransport && key && !forceHttp && !compactionRequest
          && (!inspected.hasImages || options.incrementalImagesEnabled === true)
          ? incrementalTransport.createRequestClient({ sessionKey: identity.threadId, turnId: identity.turnId, operationId: requestId,
            retryWithoutOutput: managedRetryNumber > 0,
            recoverCleanConnection: managedRecovery && ordinaryGeneratingRequest,
            trackOutputAtEgress: managedRecovery && ordinaryGeneratingRequest,
            payload: inspected.payload, url: incrementalUpstreamUrl.href, headers: websocketHeaders,
            onPreparationProgress: (progress) => requestState.onPreparationProgress?.(progress),
            onPacketSending: (progress) => requestState.onPacketSending?.(progress),
            onUploadProgress: (progress) => requestState.onUploadProgress?.(progress),
            onDrainReconciliationRequired: ({ reason, boundary } = {}) => {
              if (key) { try { operationLedger?.markUnresolvedReconciliation?.(key, { acceptance: "accepted",
                reason: reason ?? "drain_side_effect_observed", boundary }); } catch {} }
            } }) : null;
        if (upstreamClient) websocketAttempts += 1;
        serverAttempt += 1;
        const transport = upstreamClient ? "websocket" : "http";
        if (compactionRequest) compactionDeadlineAt = Date.now() + compactionAttemptTimeoutMs;
        recordUpstreamAttemptStarted(serverAttempt, attemptNumber, transport);
        outcome = await executeTurnAttempt({
        beforeUpstreamRequest: flushRecoveryPending,
        onToolDone: item => key ? operationLedger?.recordTool(key, item) : undefined,
        requestBody,
        requestEffectsPossible,
        downstream: response,
        headers: upstreamClient ? websocketHeaders : request.headers,
        method: request.method,
        targetUrl,
        firstProgressTimeoutMs: attemptFirstProgressTimeoutMs,
        progressIdleTimeoutMs,
        reasoningProgressIdleTimeoutMs,
        toolInputProgressIdleTimeoutMs: attemptToolInputProgressIdleTimeoutMs,
        compactionAttemptTimeoutMs: compactionRequest ? Math.max(1, compactionDeadlineAt - Date.now()) : compactionAttemptTimeoutMs,
        toolPreparationGraceMs,
        bufferedToolIdentityHashes,
        bufferedToolPreparationGraceMs,
        contextHint,
        adaptiveRegistry,
        adaptiveKey: identity.requestKind === "turn" ? deliveryProfileKey(request.headers, inspected, upstreamOrigin.origin) : null,
        adaptiveWaitLimitMs,
        consecutiveWaitLimitMs: serverWaitLimitMs,
        priorWaitState: chainWaitState,
        uploadAllowanceMs,
        uploadAllowanceMsPerMiB,
        maxUploadAllowanceMs,
        compactionRequest,
        onCompletedEvent: compactionTicket ? event => { compactionTerminal = event; } : undefined,
        upstreamIdleTimeoutMs,
        adaptiveStreamMinSpanMs,
        finalAttempt,
        maxBufferedResponseBytes,
        onEvent: emit,
        onSseReady: managedRecovery && identity.requestKind === "turn" && !compactionRequest ? startResponseKeepalive : undefined,
        requestState,
        deferEmptyResponseStart: managedRecovery && !requestEffectsPossible && inspected.payload?.generate !== false,
        coordinatedCapacityRetry,
        stageLocalHttpTools: stageLocalHttpTools && !upstreamClient,
        httpHandoffDeclarations: upstreamClient ? null : httpHandoffDeclarations,
        observation,
        nativeAttempt: attemptNumber,
        upstreamClient,
      });
        if (coordinatedCapacityRetry && outcome.failure?.code === "invalid_request_error"
          && outcome.policy?.category === "temporary" && CAPACITY_CODES.has(outcome.policy.reasonCode)) {
          outcome.failure.category = "capacity";
          outcome.kind = "retryable_failure";
        }
        if (!compactionRequest && !outcome.sawCompaction) chainWaitState = mergeRequestWaitState(chainWaitState, outcome);
        recordUpstreamAttemptFinished(outcome, { serverAttempt, nativeAttempt: attemptNumber, transport });
        const handoff = outcome.httpToolHandoff;
        const canSendHandoff = handoff && !draining && !requestState.cancelled && !response.destroyed && !response.writableEnded;
        if (key && operationLedger && (canSendHandoff || outcome.httpToolRecordFailed)) {
          const { requiresReconciliation } = evaluateStopOrReconciliationBoundary({
            executableToolDelivered: outcome.deliveredExecutableToolDone, unresolvedSubmission: outcome.httpToolRecordFailed });
          let failureCode;
          if (canSendHandoff) {
            const { items, responseId } = handoff;
            try {
              operationLedger.settle(key, { kind: "failed", requiresReconciliation,
                policy: { ...outcome.policy, acceptance: "accepted", retryable: false },
                ...(handoff.textOnly ? { clientContinuationItems: items.map(item => item.type === "reasoning"
                  ? deliveredClientContinuationItem(item) : item) } : { toolHandoff: { items, responseId } }) });
            } catch (error) { failureCode = error?.code ?? "MODEL_OPERATION_HTTP_HANDOFF_FAILED"; }
            if (!failureCode && (draining || requestState.cancelled || response.destroyed || response.writableEnded)) {
              failureCode = "MODEL_OPERATION_HTTP_HANDOFF_CANCELLED";
            }
            if (!failureCode) {
              stopResponseKeepalive();
              attempts.delete(key);
              recordBusinessProgress(identity);
              observation?.ended("failed");
              counters.failed += 1;
              recoveryState({ phase: "failed", reason: outcome.reason, acceptance: "accepted",
                willRetry: false, canContinueHttp: false, toolHandoff: true });
              emit({ type: handoff.textOnly ? "http_text_handoff" : "http_tool_handoff", reason: outcome.reason, transport: "http", requiresReconciliation,
                items: items.length, replayed: false });
              if (handoff.textOnly) {
                response.end(sseFrame({ type: "response.failed", sequence_number: handoff.terminalSequence,
                  response: { id: responseId, status: "failed", output: [],
                    error: { type: "server_error", code: "server_error", message: "Continue from delivered text." } } }));
                return;
              }
              response.end(sseFrame({ type: "response.completed", sequence_number: handoff.terminalSequence,
                proxy_local_tool_handoff: true, response: { id: responseId, status: "completed", output: items } }));
              return;
            }
          } else failureCode = outcome.reason;
          const preserve = () => operationLedger.settle(key, { kind: "failed", acceptance: true, requiresReconciliation,
            policy: { acceptance: "accepted", reasonCode: failureCode } });
          pendingRecoverySettlements.set(key, preserve);
          try { preserve(); pendingRecoverySettlements.delete(key); }
          catch (error) { emit({ type: "recovery_state_persistence_failed", ...recoveryPersistenceDiagnostics(error) }); }
          if (!requestState.cancelled && !response.destroyed && !response.writableEnded) {
            recoveryState({ phase: "failed", reason: failureCode, category: "local_state", acceptance: "accepted",
              willRetry: false, canContinueHttp: false });
            finishTerminalFailure("工具交接未能安全保存，已停止自动接续，请核对已收到的工具结果。",
              "http_tool_handoff_blocked", { code: failureCode, category: "local_state", acceptance: "accepted", hardFailure: true },
              outcome.upstreamHeaders);
          }
          return;
        }
        const replayWithoutOutput = !outcome.deliveredExecutableToolDone && !outcome.sawHostedTool
          && !outcome.sawNonLocalSideEffect && !outcome.visibleOutputWritten && !outcome.deliveredCompactionOutput;
        const transportOperation = upstreamClient ? incrementalTransport?.getOperation?.(requestId) : null;
        const noIrreversibleEffects = !outcome.deliveredExecutableToolDone
          && !outcome.sawHostedTool
          && !outcome.sawNonLocalSideEffect
          && !requestEffectsPossible
          && transportOperation?.recoveryReconciliationRequired !== true;
        const cancelledWithoutIrreversibleEffects = outcome.kind === "cancelled" && noIrreversibleEffects;
        const compactionDeadlineExpired = outcome.reason === "COMPACTION_CONTROL_TIMEOUT";
        const unfinishedCompactionTransient = compactionRequest && noIrreversibleEffects && !compactionDeadlineExpired
          && !outcome.deliveredCompactionOutput && !outcome.sawSubstantiveWork && !outcome.sawReplayUnsafeContent && !outcome.sawTool
          && ["temporary", "acceptance_unknown"].includes(outcome.policy?.category);
        const dirtyResponse = isDirtyModelConnectionFault(outcome.reason);
        if (dirtyResponse) invalidResponseAttempts += 1;
        const boundary = evaluateStopOrReconciliationBoundary({
          completed: outcome.kind === "completed",
          existingProtection: !cancelledWithoutIrreversibleEffects && !unfinishedCompactionTransient
            && (outcome.transportReconciliationRequired === true || transportOperation?.requiresReconciliation === true),
          visibleOutput: outcome.kind !== "cancelled" && outcome.visibleOutputWritten,
          executableToolDelivered: outcome.deliveredExecutableToolDone,
          hostedExecution: outcome.sawNonLocalSideEffect || outcome.sawHostedTool,
          possibleExternalEffects: !upstreamClient && requestEffectsPossible,
          transmission: outcome.requestTransmissionState,
          acceptance: outcome.policy?.acceptance,
          cancelled: outcome.kind === "cancelled",
          retryable: outcome.policy?.retryable,
          retryExhausted: dirtyResponse && invalidResponseAttempts >= 3,
        });
        outcome.requiresReconciliation = boundary.requiresReconciliation;
        if (outcome.requiresReconciliation) outcome.policy = { ...outcome.policy, retryable: false,
           acceptance: outcome.policy?.acceptance === "accepted" || [true, "accepted"].includes(outcome.transportAcceptance) ? "accepted" : "unknown" };
        else if (dirtyResponse && !boundary.canRetry) {
          outcome.policy = { ...outcome.policy, retryable: false };
          outcome.recoveryExhausted = invalidResponseAttempts >= 3;
        }
        observedLocalToolForStaging ||= outcome.observedLocalToolForStaging;
        const effectiveAttemptNumber = attemptNumber + (observedLocalToolForStaging ? serverAttempt - 1 : capacityRetries);
        const localToolRetryLimitReached = observedLocalToolForStaging && effectiveAttemptNumber >= maxConsecutiveAttempts;
        const retryStagedLocalTool = outcome.stagedLocalToolReset && !localToolRetryLimitReached
          && (chainWaitState.waitBudgetSpentMs ?? 0) < serverWaitLimitMs;
        const sameOperationReplay = replayWithoutOutput && !outcome.deliveredResponseCreated && !compactionDeadlineExpired
          && !localToolRetryLimitReached && (!outcome.observedLocalToolForStaging || retryStagedLocalTool)
          && outcome.transportRetryWithoutOutput !== false
          && transportOperation?.canRetry !== false
          && !outcome.requiresReconciliation;
        outcome.nativeRecovery = !compactionRequest && !outcome.sawCompaction
          && !outcome.requiresReconciliation && (!dirtyResponse || boundary.canRetry)
          && ["temporary", "acceptance_unknown"].includes(outcome.policy?.category) && !sameOperationReplay;
        const prewarmOnlyDisconnect = upstreamClient && ordinaryGeneratingRequest
          && !outcome.requiresReconciliation && replayWithoutOutput && noIrreversibleEffects
          && requestState.downstreamFrames === 0 && transportOperation?.prewarmOnlyDisconnected === true;
        const fallbackPayload = upstreamClient && transportOperation?.prewarmOnlyDisconnected !== true && !outcome.requiresReconciliation
          && ["payload_too_large", "transport_capacity"].includes(outcome.policy?.category) && replayWithoutOutput;
        const fallbackCompatibility = upstreamClient && transportOperation?.prewarmOnlyDisconnected !== true
          && !outcome.requiresReconciliation && replayWithoutOutput && !outcome.sawTool && !outcome.sawExecutableToolDone
          && (outcome.policy?.httpCompatibilityFallback === true
            || incrementalTransport.getOperation?.(requestId)?.prewarmCompatibilityFallback === true);
        const fallbackPrewarm = prewarmOnlyDisconnect && Array.isArray(fullCapacityPayload?.input)
          && transportOperation.prewarmHttpFallback === true && transportOperation.httpFallbackEligible === true;
        const ledgerOutcome = prewarmOnlyDisconnect ? { ...outcome, policy: { ...outcome.policy, acceptance: "not_sent" } }
          : fallbackPayload || fallbackCompatibility ? { ...outcome, policy: { ...outcome.policy, acceptance: "rejected" } } : outcome;
        if (key && compactionTicket) {
          if (operationLedger?.settleCompaction(compactionTicket, key, ledgerOutcome, compactionTerminal)) {
            emit({ type: "compaction_continuity_recorded" });
          }
        } else if (key && outcome.kind !== "completed") operationLedger?.settle(key, ledgerOutcome);
        const capacityFailure = outcome.failure?.category === "capacity" && !fallbackPrewarm;
        if (capacityFailure && !(coordinatedCapacityRetry
          && effectiveAttemptNumber < maxConsecutiveAttempts && !prior?.replayUnsafe
          && outcome.kind === "retryable_failure" && outcome.policy?.category === "temporary"
          && CAPACITY_CODES.has(outcome.policy.reasonCode) && outcome.failure.emptyCapacityEnvelope === true
          && [200, 503].includes(outcome.httpStatus) && !outcome.localRejection
          && noIrreversibleEffects && sameOperationReplay && !outcome.sawCompaction && !outcome.sawContent
          && !outcome.sawReplayUnsafeContent && !outcome.sawSubstantiveWork && !outcome.sawTool
          && !outcome.sawExecutableToolDone && !outcome.preparationPending)) break;
        if (!upstreamClient && websocketAttempts > 0 && outcome.kind === "completed") {
          incrementalTransport?.completeHttpFallback?.(requestId, { approvedFallback });
        }
        if (upstreamClient && outcome.kind === "completed") {
          websocketCooldowns.delete(identity.threadId);
          if (fullCapacityPayload) websocketCapacity.clear(identity.threadId);
        }
        const fallbackNetwork = upstreamClient && (transportOperation?.prewarmOnlyDisconnected !== true || prewarmOnlyDisconnect)
          && sameOperationReplay && outcome.policy?.retryable && websocketAttempts >= 2;
        if (upstreamClient && replayWithoutOutput && !sameOperationReplay) {
          emit({ type: outcome.requiresReconciliation ? "managed_retry_reconciliation_required" : "managed_retry_deferred_to_native", reason: outcome.reason,
            transport: "websocket", acceptance: outcome.policy?.acceptance,
            transportRetryWithoutOutput: false, nativeRecovery: outcome.nativeRecovery,
            requiresReconciliation: outcome.requiresReconciliation,
            frames: outcome.frames, progressObserved: outcome.progressObserved });
        }
        if (upstreamClient && outcome.nativeRecovery) deferWebsocket(identity.threadId);
        if (managedRecovery && !compactionRequest && (fallbackPrewarm || fallbackPayload || fallbackNetwork || fallbackCompatibility) && !requestState.cancelled) {
          if (fallbackPrewarm || fallbackPayload && fullCapacityPayload && outcome.policy.category === "payload_too_large"
            && outcome.policy.acceptance === "not_sent") {
            await websocketCapacity.remember(identity.threadId, fullCapacityPayload, { signal: requestState.inspectionAbort.signal });
          }
          if (requestState.cancelled) return;
          const retryAfterMs = deferWebsocket(identity.threadId, { capacityBound: fallbackPrewarm === true });
          incrementalTransport.invalidate(identity.threadId, "http_fallback");
          forceHttp = true;
          approvedFallback = true;
          compatibilityHttpFallback = fallbackCompatibility === true && serverAttempt === 1
            && outcome.policy.acceptance === "rejected" && outcome.frames === 0;
          recoveryState({ phase: "retrying", reason: fallbackPrewarm ? "websocket_internal_prewarm_requires_http" : fallbackPayload
            ? (outcome.policy.category === "transport_capacity" ? "websocket_capacity_requires_http" : "websocket_payload_requires_http")
            : fallbackCompatibility ? "websocket_parameters_require_http" : "websocket_http_fallback",
            acceptance: outcome.policy.acceptance, willRetry: true, canContinueHttp: false, retryAfterMs, websocketAttempts,
            originalReason: outcome.policy.reasonCode, serverAttempt, nativeAttempt: attemptNumber,
            nextServerAttempt: serverAttempt + 1, transport: "ws", nextTransport: "http", retryAction: "retry",
            category: outcome.policy.category, attemptStarted: false,
            failureDiagnostics: outcome.failureDiagnostics,
            httpStatusCode: outcome.httpStatus ?? outcome.failureDiagnostics?.statusCode ?? null });
          if (fallbackCompatibility) emit({ type: "websocket_compatibility_fallback",
            code: outcome.failure?.code ?? outcome.diagnosticFailure?.code,
            parameter: outcome.failure?.parameter ?? outcome.diagnosticFailure?.parameter ?? null,
            terminalOutcome: outcome.policy.terminalOutcome ?? null });
          requestBody.approveReplay();
          continue;
        }
        if (!managedRecovery || requestState.cancelled || outcome.kind === "completed"
          || !outcome.policy?.retryable || !sameOperationReplay) break;
        managedRetryNumber += 1;
        const largeHttpWait = !upstreamClient && requestBody.bytes >= largeHttpBodyBytes;
        const delayMs = capacityFailure
          ? nativeRetryDelay({ elapsedMs: outcome.elapsedMs, attemptNumber: effectiveAttemptNumber,
            maxConsecutiveAttempts, chainElapsedMs: Date.now() - chainStartedAt, rapidRetryMinimumMs,
            fastRetryThresholdMs, fastRetryDelayMs }).delayMs
          : Math.min(60_000, managedRetryBaseMs * 2 ** Math.min(6, managedRetryNumber - 1));
        const action = await waitForRecovery({
          delayMs,
          reason: outcome.policy.reasonCode,
          waitContext: largeHttpWait ? "large_http_retransmission_waiting" : null,
          acceptance: outcome.policy.acceptance, retryNumber: managedRetryNumber,
          httpStatusCode: outcome.httpStatus ?? outcome.failureDiagnostics?.statusCode,
          serverAttempt, nativeAttempt: attemptNumber, transport, failureDiagnostics: outcome.failureDiagnostics,
          category: outcome.policy.category,
          retryAction: upstreamClient && outcome.policy.invalidateSession ? "reconnect" : "retry",
        });
        if (action === "cancel" || requestState.cancelled) return;
        if (capacityFailure || retryStagedLocalTool) {
          if (response.destroyed || response.writableEnded) return;
          if (capacityFailure) capacityRetries += 1;
          if (retryStagedLocalTool) retriedStagedLocalTool = true;
          requestState.recovery = createStreamRecovery(requestId);
        }
        forceHttp = forceHttp || retryStagedLocalTool || action === "continue_http";
        requestBody.approveReplay();
      }
      emit({
        type: "turn_attempt_finished",
        attemptNumber,
        kind: outcome.kind,
        phase: outcome.phase,
        endCause: outcome.endCause,
        requiresReconciliation: outcome.requiresReconciliation,
        acceptance: outcome.policy?.acceptance,
        requestTransmissionState: outcome.requestTransmissionState,
        requestEffectsPossible,
        failureDiagnostics: outcome.failureDiagnostics,
        contextPreparationHint: outcome.contextPreparationHint,
        reason: outcome.reason,
        failureParameter: outcome.failure?.parameter ?? outcome.diagnosticFailure?.parameter ?? null,
        terminalOutcome: outcome.policy?.terminalOutcome ?? null,
        elapsedMs: outcome.elapsedMs,
        frames: outcome.frames,
        sawContent: outcome.sawContent,
        sawReplayUnsafeContent: outcome.sawReplayUnsafeContent,
        sawSubstantiveWork: outcome.sawSubstantiveWork,
        sawExecutableToolDone: outcome.sawExecutableToolDone,
        sawTool: outcome.sawTool,
        sawCompaction: outcome.sawCompaction,
        sawHostedTool: outcome.sawHostedTool,
        toolItemTypes: outcome.toolItemTypes,
      });
      if (outcome.localRejection) {
        if (key) attempts.delete(key);
        recoveryState({ phase: "failed", reason: outcome.reason, category: "local_state",
          acceptance: "not_sent", willRetry: false, canContinueHttp: false });
        finishTerminalFailure("本地重复操作保护已拒绝本次发送，原操作状态已保留，请核对已有输出后继续。",
          "local_operation_rejected", { code: outcome.reason, category: "local_state", acceptance: "not_sent",
            localRejection: true, previousFailure: outcome.previousFailure }, outcome.upstreamHeaders);
        return;
      }
      const replayUnsafe = Boolean(prior?.replayUnsafe
        || outcome.sawReplayUnsafeContent || outcome.sawSubstantiveWork || outcome.sawTool
        || outcome.sawExecutableToolDone || outcome.sawCompaction || outcome.sawHostedTool);
      if (requestState.cancelled || outcome.kind === "cancelled") {
        if (!compactionRequest && !outcome.sawCompaction) {
          rememberAttemptFailure(attemptNumber, chainStartedAt, { replayUnsafe,
            ...mergeRequestWaitState({}, outcome),
            progressIdentityState: outcome.progressIdentityState, firstProgressRetryProbeUsed: firstProgressRetryProbe });
        }
        return;
      }
      if (outcome.kind === "completed") {
        recoveryState({ phase: "completed", reason: "upstream_completed", acceptance: "accepted",
          willRetry: false, canContinueHttp: false });
        recoveryHandoff.completeStateUpdate(() => {
          if (key) attempts.delete(key);
          if (outcome.sawSubstantiveWork || outcome.sawExecutableToolDone) recordBusinessProgress(identity);
        });
        settleCompletedRecovery(key, () => operationLedger?.settle(key, outcome));
        counters.completed += 1;
        counters.actualCompletions += 1;
        return;
      }
      if (outcome.sawSubstantiveWork || outcome.deliveredExecutableToolDone) recordBusinessProgress(identity);
      if (outcome.reason === "ADAPTIVE_WAIT_LIMIT" && !outcome.requiresReconciliation) {
        finishAdaptiveWait(outcome.reason, outcome.upstreamHeaders);
        return;
      }
      const nativeRetryFallback = ["temporary", "acceptance_unknown"].includes(outcome.policy?.category)
        && !outcome.requiresReconciliation && !outcome.recoveryExhausted && !outcome.sawCompaction && identity.requestKind !== "compaction";
      const localWaitFailure = ["adaptive_wait_timeout", "local_phase_timeout"].includes(outcome.kind);
      if (outcome.policy && !outcome.policy.retryable && !nativeRetryFallback && (!localWaitFailure || outcome.requiresReconciliation)) {
        stopResponseKeepalive();
        const policy = outcome.policy;
        const unresolved = outcome.requiresReconciliation
          && !["authentication", "quota", "safety", "permanent"].includes(policy.category);
        const notice = unresolved
          ? "上游是否完成了本次请求仍待核对，已保留操作状态并停止自动重发，避免重复生成或执行工具。"
          : outcome.recoveryExhausted ? "上游连接多次异常，已自动重连仍未恢复，已有信息已保留，请稍后继续。"
            : policy.category === "authentication" ? "模型认证失败，请重新登录或刷新认证后继续。"
            : policy.category === "quota" ? USAGE_LIMIT_NOTICE
              : policy.category === "safety" ? safetyPolicyNotice(outcome.failure)
                : permanentFailureNotice(outcome.failure);
         const onlyCompatibilityHeaders = compatibilityHttpFallback && serverAttempt === 2 && response.statusCode === 200
           && requestState.downstreamFrames === 0
            && !requestState.keepaliveAccountingDirty && !requestState.keepaliveAccountingPending
            && isKeepaliveWritable(requestState.wsResponseSocket) && isKeepaliveQueueEmpty(requestState.wsResponseSocket)
            && Number.isSafeInteger(requestState.wsResponseHeadBytes)
            && requestState.wsResponseSocket.bytesWritten === requestState.wsResponseHeadBytes + requestState.wsResponseKeepaliveBytes
            && requestState.recovery.isUnstarted();
         const quietHttpRejectionStatus = managedRecovery && key && identity.requestKind === "turn"
           && ["/v1/responses", "/backend-api/codex/responses"].includes(targetUrl.pathname)
           && inspected.payload?.generate !== false && !Object.hasOwn(inspected.payload ?? {}, "compaction_trigger")
           && (outcome.kind === "permanent_failure" || policy.httpStatusOverridesGenericCode === true)
           && !outcome.sawCompaction && !outcome.requiresReconciliation
           && (!response.headersSent || onlyCompatibilityHeaders)
           && !outcome.upstreamHeaders?.["content-encoding"] && outcome.frames === 0 && !outcome.progressObserved && !replayUnsafe
           && !outcome.deliveredExecutableToolDone && !outcome.failure?.safetyPolicy
           && policy.category === "permanent" && policy.acceptance === "rejected"
           && policy.reasonCode !== "context_length_exceeded" && notice === PERMANENT_FAILURE_NOTICE
           ? outcome.observedHttpRejectionStatus : undefined;
         if (key) attempts.delete(key);
         if (!quietHttpRejectionStatus || requestState.recoverySequence) recoveryState({
           phase: quietHttpRejectionStatus ? "completed" : "failed", reason: policy.reasonCode, acceptance: policy.acceptance,
          category: policy.category, willRetry: false, canContinueHttp: false });
        finishTerminalFailure(notice, unresolved ? "request_acceptance_unresolved" : "model_terminal_failure", {
          category: policy.category, code: policy.reasonCode, reason: outcome.reason, acceptance: policy.acceptance,
          hardFailure: outcome.handoffToolPublished && !(unresolved && outcome.sawNonLocalSideEffect
            && requestState.publishedNotice && !outcome.failure && !outcome.sawCompaction),
           ...(quietHttpRejectionStatus ? { quietHttpRejectionStatus } : {}),
        }, outcome.upstreamHeaders);
        return;
      }
      if (outcome.sawSubstantiveWork) recordBusinessProgress(identity);
      const currentWaitLimitMs = serverWaitLimitMs;
      const retryableAdaptiveIdle = outcome.kind === "adaptive_wait_timeout"
        && Boolean(key) && !replayUnsafe;
      const progressRetryProbeUsed = Boolean(prior?.progressRetryProbeUsed || progressRetryProbe);
      const retryState = { replayUnsafe,
        ...(!compactionRequest && !outcome.sawCompaction ? mergeRequestWaitState({}, outcome) : {}),
        progressIdentityState: outcome.progressIdentityState,
        firstProgressRetryProbeUsed: Boolean(prior?.firstProgressRetryProbeUsed || firstProgressRetryProbe),
        firstProgressRetryProbePending: !compactionRequest && !outcome.sawCompaction && !replayUnsafe
          && !prior?.firstProgressRetryProbeUsed && !firstProgressRetryProbe
          && retryFirstProgressTimeoutMs > firstProgressTimeoutMs
          && outcome.reason === "FIRST_PROGRESS_TIMEOUT" && outcome.endCause === "local_timer"
          && outcome.firstProgressDelayMs === null,
        progressRetryProbeUsed,
        progressRetryProbePending: !progressRetryProbeUsed && retryProgressIdleTimeoutMs > progressIdleTimeoutMs
          && outcome.reason === "PROGRESS_IDLE_TIMEOUT" && outcome.endCause === "local_timer"
          && outcome.phase === "tool_parameters" && !outcome.sawExecutableToolDone };
      if (outcome.kind === "adaptive_wait_timeout") {
        if (!retryableAdaptiveIdle) {
          finishAdaptiveWait(outcome.reason, outcome.upstreamHeaders);
          return;
        }
        emit({ type: "adaptive_idle_retry_eligible", attemptNumber, finalAttempt,
          waitBudgetRemainingMs: Math.max(0, currentWaitLimitMs - (outcome.waitBudgetSpentMs ?? 0)) });
      }
      if (outcome.failure?.safetyPolicy) {
        if (key) attempts.delete(key);
        const details = { category: "safety_policy", code: outcome.failure.code, reason: outcome.reason };
        const notice = safetyPolicyNotice(outcome.failure);
        if (identity.requestKind === "compaction" || outcome.sawCompaction) {
          ensureSseHead(response, outcome.upstreamHeaders ?? {});
          response.end(requestState.recovery.fail(outcome.failure.code, notice));
          counters.failed += 1;
          emit({ type: "safety_policy_terminal_failure", ...details });
        } else {
          finishTerminalFailure(`\n\n${notice}`, "safety_policy_terminal_failure", details, outcome.upstreamHeaders);
        }
        return;
      }
      if (outcome.kind === "local_phase_timeout") {
        const onlyLocalFunctions = outcome.toolItemTypes.length > 0
          && outcome.toolItemTypes.every(type => type === "function_call")
          && !outcome.sawHostedTool && !outcome.sawCompaction;
        const preparationNotDelivered = outcome.failure.category === "tool_preparation"
          && outcome.preparationPending && !outcome.sawExecutableToolDone;
        const heldContextCompletion = outcome.failure.category === "tool_completion"
          && outcome.holdingToolDone && outcome.toolNames.length > 0
          && outcome.toolNames.every(name => CONTEXT_CONTROL_FUNCTION_NAMES.has(name));
        const safeLocalRetry = onlyLocalFunctions && !outcome.sawSubstantiveWork
          && !outcome.deliveredExecutableToolDone && (preparationNotDelivered || heldContextCompletion);
        const localAttemptLimit = Math.min(MAX_LOCAL_TOOL_ATTEMPTS, maxConsecutiveAttempts);
        if (safeLocalRetry && key && attemptNumber < localAttemptLimit) {
          rememberAttemptFailure(attemptNumber, chainStartedAt, retryState);
          ensureSseHead(response, outcome.upstreamHeaders ?? {});
          response.end();
          counters.retrySignals += 1;
          emit({ type: "local_tool_phase_retry_signal", reason: outcome.reason, category: outcome.failure.category,
            attemptNumber, maxAttempts: localAttemptLimit, retrySafety: preparationNotDelivered ? "arguments_not_delivered" : "context_completion_held" });
          return;
        }
        if (key) attempts.delete(key);
        const notice = safeLocalRetry && key
          ? "\n\n本地工具阶段等待超时，已达到有限自动重试上限，请继续。"
          : "\n\n本地工具准备或完成确认等待超时，本轮未自动重试，请继续。";
        if (key) {
          waitTerminals.set(key, { notice, reason: outcome.reason, updatedAt: Date.now() });
        }
        finishTerminalFailure(notice, "local_tool_phase_timeout", {
          category: outcome.failure.category, reason: outcome.reason, safeLocalRetry, attemptNumber, maxAttempts: localAttemptLimit,
        }, outcome.upstreamHeaders);
        return;
      }
      if (identity.requestKind === "compaction" || outcome.sawCompaction) {
        const terminalCompactionFailure = !key || finalAttempt
          || outcome.kind === "permanent_failure"
          || outcome.kind === "usage_limit";
        if (terminalCompactionFailure) {
          ensureSseHead(response, outcome.upstreamHeaders);
          response.end(requestState.recovery.fail(
            "proxy_compaction_failed",
            "The compaction stream failed before a valid upstream completion.",
          ));
          if (key) attempts.delete(key);
          counters.failed += 1;
          emit({ type: "compaction_stream_terminal_failure", reason: outcome.reason, untrackedIdentity: !key });
          return;
        }
        rememberAttemptFailure(attemptNumber, chainStartedAt, retryState);
        ensureSseHead(response, outcome.upstreamHeaders ?? {});
        response.end();
        counters.retrySignals += 1;
        emit({ type: "compaction_retry_signal", reason: outcome.reason ?? "UNKNOWN" });
        return;
      }
      if (!key) {
        const notice = outcome.kind === "usage_limit"
          ? USAGE_LIMIT_NOTICE
          : outcome.kind === "permanent_failure"
            ? permanentFailureNotice(outcome.failure)
            : NETWORK_EXHAUSTED_NOTICE;
        finishTerminalFailure(notice, "untracked_identity_terminal_failure", {
          reason: outcome.reason,
          category: outcome.failure?.category ?? "network",
        }, outcome.upstreamHeaders);
        return;
      }
      if (outcome.kind === "permanent_failure") {
        attempts.delete(key);
        finishTerminalFailure(permanentFailureNotice(outcome.failure), "permanent_failure_terminal_failure", {
          code: outcome.failure?.code ?? null,
          reason: outcome.reason,
        }, outcome.upstreamHeaders);
        return;
      }
      if (outcome.kind === "usage_limit") {
        attempts.delete(key);
        finishTerminalFailure(USAGE_LIMIT_NOTICE, "usage_limit_terminal_failure", {
          reason: outcome.reason,
        }, outcome.upstreamHeaders);
        return;
      }
      const failedAttemptNumber = attemptNumber + (observedLocalToolForStaging ? serverAttempt - 1 : capacityRetries);
      rememberAttemptFailure(failedAttemptNumber, chainStartedAt, retryState);
      if (failedAttemptNumber >= maxConsecutiveAttempts) {
        const notice = outcome.failure?.category === "capacity" ? CAPACITY_EXHAUSTED_NOTICE : NETWORK_EXHAUSTED_NOTICE;
        attempts.delete(key);
        if (capacityRetries > 0 || retriedStagedLocalTool) {
          recoveryState({ phase: "failed", reason: outcome.policy.reasonCode, acceptance: outcome.policy.acceptance,
            category: outcome.failure?.category ?? outcome.policy.category, willRetry: false, canContinueHttp: false,
            serverAttempt, nativeAttempt: attemptNumber });
        }
        if (retryableAdaptiveIdle || prior?.waitBudgetSpentMs) {
          waitTerminals.set(key, { notice, reason: "RETRY_EXHAUSTED", updatedAt: Date.now() });
        }
        finishTerminalFailure(notice, "retry_exhausted_terminal_failure", {
          attemptNumber: failedAttemptNumber,
          category: outcome.failure?.category ?? "network",
          reason: outcome.reason,
        }, outcome.upstreamHeaders);
        return;
      }
      const retryDelay = nativeRetryDelay({ elapsedMs: outcome.elapsedMs, attemptNumber, maxConsecutiveAttempts,
        chainElapsedMs: Date.now() - chainStartedAt, rapidRetryMinimumMs, fastRetryThresholdMs, fastRetryDelayMs });
      const rapidDelayMs = retryDelay.delayMs;
      if (rapidDelayMs > 0) {
        emit({ type: "rapid_retry_wait_started", attemptNumber, delayMs: rapidDelayMs, reason: outcome.reason,
          fastFailure: retryDelay.fast, fastRetryThresholdMs, fastRetryDelayMs, finalGapMs: retryDelay.finalGapMs });
        if (!await waitForRetry(rapidDelayMs, requestState, {
          onKeepalive: () => {
            if (!response.destroyed && !response.writableEnded) {
              ensureSseHead(response, outcome.upstreamHeaders ?? {});
              response.write(sseFrame({ type: "proxy.keepalive" }));
            }
          },
        })) return;
      }
      ensureSseHead(response, outcome.upstreamHeaders ?? {});
      response.end();
      counters.retrySignals += 1;
      emit({ type: "native_retry_signal", attemptNumber, reason: outcome.reason, category: outcome.failure?.category ?? "network",
        failureDiagnostics: outcome.failureDiagnostics });
    } catch (error) {
      if (error.recoveryStatePendingAdmission === true) {
        const attempt = Object.getOwnPropertyDescriptor(error, "nativeTransportAttempt")?.value;
        if (key && operationClaims.get(key) === claim && attempt?.operationId === requestId
          && attempt.acceptance === false && attempt.requestTransmissionState === "not_sent") {
          const settle = () => operationLedger?.settle(key, { kind: "failed", policy: { acceptance: "not_sent" } });
          pendingRecoverySettlements.set(key, settle);
          try { settle(); pendingRecoverySettlements.delete(key); }
          catch (saveError) {
            if (!persistenceFailure(saveError)) throw saveError;
            emit({ type: "recovery_state_persistence_failed", ...recoveryPersistenceDiagnostics(saveError) });
          }
        }
        emit({ type: "recovery_state_pending_admission_rejected", acceptance: "not_sent", ...recoveryPersistenceDiagnostics(error) });
        if (!response.destroyed && !response.headersSent) {
          response.writeHead(503, { "content-type": "application/json; charset=utf-8" });
          response.end(JSON.stringify({ error: { type: "local_state", code: error.code,
            message: "Recovery state must be saved before a new upstream request." } }));
        } else if (!response.destroyed) response.end();
        return;
      }
      if (/^INTERNAL_MEMORY_/u.test(error.code ?? "")) { internalFailure(response, error); return; }
      if (requestState.compactionPreparationTimedOut && !requestState.cancelled) {
        error = Object.assign(new Error("Compaction classification budget exhausted"), { code: "COMPACTION_CONTROL_TIMEOUT" });
      }
      if (error.code === "COMPACTION_CONTROL_TIMEOUT" && identity.requestKind === "compaction" && !requestState.cancelled) {
        counters.failed += 1;
        observation?.ended("failed");
        emit({ type: "compaction_preparation_timeout", timeoutMs: compactionAttemptTimeoutMs, upstreamRequestStarted: false });
        if (!response.destroyed && !response.headersSent) {
          response.writeHead(504, { "content-type": "application/json; charset=utf-8", "connection": "close" });
          response.end(JSON.stringify({ error: { type: "server_error", code: "proxy_compaction_timeout", message: "Compaction request exceeded its classified time budget." } }));
        }
        return;
      }
      if (requestState.cancelled || error.code === "REQUEST_ABORTED") return;
      counters.failed += 1;
      observation?.ended("failed");
      if (/^MODEL_OPERATION_/u.test(error.code ?? "")) {
        const notice = error.code === "MODEL_OPERATION_LEDGER_FULL"
          ? "尚未核实的操作记录已达到保护上限，请先核对已有操作，再开始新请求。"
          : "操作保护记录暂时无法安全保存，已停止发送新请求，请检查本机状态文件。";
        const acceptance = ["accepted", "unknown"].includes(error.requestAccepted) ? error.requestAccepted : "not_sent";
        recoveryState({ phase: "failed", reason: error.code, acceptance, category: "local_state",
          willRetry: false, canContinueHttp: false });
        finishTerminalFailure(notice, "operation_state_terminal_failure", { code: error.code,
          category: "local_state", acceptance, hardFailure: requestState.httpHandoffToolPublished });
        return;
      }
      if (requestState.httpHandoffToolPublished) {
        if (!response.destroyed && !response.writableEnded) {
          finishTerminalFailure("已有工具交付记录，本轮未自动重发，请核对结果后继续。",
            "http_tool_handoff_blocked", { code: "MODEL_OPERATION_HTTP_HANDOFF_FAILED",
              category: "local_state", acceptance: "accepted", hardFailure: true });
        }
        return;
      }
      if (error instanceof RequestInspectionError || error.localRequestFailure) {
        emit({ type: "request_body_rejected", code: error.code, stage: error.stage ?? "inspect",
          encodedBytes: error.encodedBytes ?? null, decodedBytes: error.decodedBytes ?? null,
          limit: error.limit ?? null, upstreamRequestStarted: false, retryable: error.statusCode === 503 });
        if (error.statusCode === 413 && identity.requestKind === "turn"
          && !/\/responses\/compact\/?$/u.test(targetUrl.pathname)) {
          if (!response.destroyed && !response.headersSent) {
            ensureSseHead(response);
            response.end(requestState.recovery.finish(LOCAL_REQUEST_TOO_LARGE_NOTICE));
          }
          return;
        }
        if (!response.destroyed && !response.headersSent) {
          const headers = { "content-type": "application/json; charset=utf-8", "connection": "close" };
          if (error.statusCode === 503) headers["retry-after"] = "1";
          if (error.statusCode === 503 && !requestPreparationComplete
            && typeof localAdmissionNonce === "string" && /^[a-f0-9]{64}$/u.test(localAdmissionNonce)) {
            headers["x-codex-local-admission-proof"] = localAdmissionNonce;
          }
          response.writeHead(error.statusCode, headers);
          response.end(JSON.stringify({ error: { type: error.errorType, code: error.code, message: error.message } }));
        }
        return;
      }
      emit({ type: "guarded_request_error", code: error.code ?? "UNEXPECTED_ERROR", message: error.message });
      if (error.code === "BODY_LIMIT_EXCEEDED") {
        response.writeHead(413, { "content-type": "application/json; charset=utf-8", "connection": "close" });
        response.end(JSON.stringify({ error: { type: "request_too_large", message: "Model request exceeded proxy buffer limit." } }));
        return;
      }
      if (!response.destroyed) {
        const prior = key ? attempts.get(key) : null;
        const nextFailure = key ? (prior?.failures ?? 0) + 1 : null;
        const chainStartedAt = prior?.startedAt ?? Date.now();
        if (identity.requestKind === "compaction") {
          const terminalCompactionFailure = !key || nextFailure >= maxConsecutiveAttempts;
          ensureSseHead(response);
          if (terminalCompactionFailure) {
            response.end(requestState.recovery.fail("proxy_compaction_failed", "The compaction request could not be forwarded."));
            if (key) attempts.delete(key);
            counters.failed += 1;
          } else {
            rememberAttemptFailure(nextFailure, chainStartedAt);
            response.end();
            counters.retrySignals += 1;
          }
          return;
        }
        if (!key) {
          finishTerminalFailure(PERMANENT_FAILURE_NOTICE, "untracked_identity_terminal_failure", {
            reason: error.code ?? "UNEXPECTED_ERROR",
          });
          return;
        }
        if (nextFailure >= maxConsecutiveAttempts) {
          attempts.delete(key);
          finishTerminalFailure(PERMANENT_FAILURE_NOTICE, "guarded_error_terminal_failure", {
            attemptNumber: nextFailure,
            reason: error.code ?? "UNEXPECTED_ERROR",
          });
        } else {
          rememberAttemptFailure(nextFailure, chainStartedAt);
          ensureSseHead(response);
          response.end();
          counters.retrySignals += 1;
          emit({ type: "guarded_error_retry_signal", attemptNumber: nextFailure });
        }
      }
    } finally {
      finish();
    }
  });
  const nativeWebSockets = options.nativeWebSocketEnabled === true && incrementalTransport
    ? attachNativeResponsesBridge({ server,
      createRequestClient: input => incrementalTransport.createRequestClient(input),
      async prepareBodySource({ source, request, signal, forceSourceInspection }) {
        const lease = requestBufferBudget.lease();
        const preparation = prepareRequestBodySource(request, { source, lease, inspector: requestInspector,
          signal, forceSourceInspection, contentEncoding: "identity", maxBufferedRequestBytes,
          retainUntilReleased: true, onWaiting: () => nativeEvent({ type: "native_ws_source_workspace_wait" }) });
        bodyPreparations.add(preparation);
        try { return { ...await preparation, lease }; }
        finally { bodyPreparations.delete(preparation); }
      },
      async executeHttpAttempt({ context, operationId, metadata, requestPath, payload, prepared, headers, signal, downstream, isTerminal, knownFunctions,
        attemptNumber, observeDirectHttpTransmission }) {
        const isInternalMemoryHttp = Boolean(context?.internalMemory);
        const pathname = String(requestPath ?? "").split("?")[0];
        const reject = code => Object.assign(new Error(code), { code, localRequestFailure: true,
          requestAccepted: false, requestTransmissionState: "not_sent" });
        let compactionRequest = false;
        let stateThreadId;
        let stateTurnId;
        let stateRequestKind;
        if (isInternalMemoryHttp) {
          if (!prepared?.sourceBased || context.key || context.operationId !== operationId
            || payload.generate === false || !["extract", "consolidate", "compaction"].includes(context.internalMemory.kind)
            || context.internalMemory.kind === "compaction" && metadata.request_kind !== "compaction"
            || !["/v1/responses", "/backend-api/codex/responses"].includes(pathname)) {
            throw reject("INTERNAL_MEMORY_DESCRIPTOR_INVALID");
          }
          compactionRequest = context.internalMemory.kind === "compaction";
          stateThreadId = context.internalMemory.bindingKey;
          stateTurnId = context.internalMemory.nativeTurnId;
          stateRequestKind = context.internalMemory.kind;
        } else {
          const identity = classifyCodexModelRequest({ method: "POST", url: requestPath, headers });
          compactionRequest = identity.requestKind === "compaction";
          if (!context?.key || context.operationId !== operationId || context.key !== attemptKey(identity)
            || identity.threadId !== metadata.thread_id || identity.turnId !== metadata.turn_id
            || !["turn", "compaction"].includes(identity.requestKind) || payload.generate === false
            || compactionRequest && metadata.request_kind !== "compaction"
            || !["/v1/responses", "/backend-api/codex/responses"].includes(pathname)) throw reject("NATIVE_HTTP_IDENTITY_REQUIRED");
          stateThreadId = identity.threadId;
          stateTurnId = identity.turnId;
          stateRequestKind = identity.requestKind;
        }
        const lease = requestBufferBudget.lease();
        if (!lease.reserve(JSON_REQUEST_WORKSPACE_BYTES)) { lease.release(); throw reject("NATIVE_HTTP_BUFFER_CAPACITY"); }
        let requestBody;
        try {
          if (prepared?.sourceBased) {
            const source = await createSourceHttpRequestBody(prepared.inspected.sourceDocument, { signal,
              normalizeLocalNotices: !isInternalMemoryHttp });
            requestBody = createSourceRequestBodyOwner(source, { retainUntilReleased: true, onRelease: () => lease.release() });
            await source.release();
          } else {
            const httpPayload = { ...normalizeLocalNoticePayload(payload), stream: true };
            delete httpPayload.type;
            delete httpPayload.generate;
            delete httpPayload.previous_response_id;
            const bytes = measureJsonRequestBody(httpPayload);
            requestBody = createJsonRequestBodyOwner(lease, { payload: httpPayload, bytes, retainUntilReleased: true });
          }
        } catch (error) { lease.release(); throw error; }
        const bytes = requestBody.bytes;
        const state = { requestId: operationId, threadId: stateThreadId, turnId: stateTurnId, requestKind: stateRequestKind,
          ...(isInternalMemoryHttp ? { internalMemory: true } : {}),
          cancelled: false, currentAbort: null, downstreamFrames: 0, recovery: createStreamRecovery(operationId) };
        const cancel = () => {
          if (isTerminal()) return;
          state.cancelled = true;
          state.currentAbort?.();
          downstream.destroy();
        };
        try {
          if (signal.aborted || draining) throw reject("ABORT_ERR");

          const httpHeaders = { ...headers, accept: "text/event-stream", "content-type": "application/json" };
          delete httpHeaders["content-encoding"];
          delete httpHeaders[INTERNAL_MEMORY_CONNECTION_HEADER];
          if (compactionRequest) {
            const sourceDocument = prepared?.sourceBased ? prepared.inspected.sourceDocument : null;
            const responsesLite = sourceDocument?.getNode(["client_metadata", "ws_request_header_x_openai_internal_codex_responses_lite"]);
            if (payload.client_metadata?.ws_request_header_x_openai_internal_codex_responses_lite === "true"
              || responsesLite && sourceDocument.isString(responsesLite, "true")) {
              httpHeaders["x-openai-internal-codex-responses-lite"] = "true";
            }
          }
          const httpBeta = String(httpHeaders["openai-beta"] ?? "").split(",").map(value => value.trim())
            .filter(value => value && !/^responses_websockets(?:\s*=|$)/iu.test(value)).join(",");
          if (httpBeta) httpHeaders["openai-beta"] = httpBeta;
          else delete httpHeaders["openai-beta"];
          signal.addEventListener("abort", cancel, { once: true });
          nativeEvent({ type: "native_http_attempt_started", operationId, attemptNumber, bytes,
            ...(isInternalMemoryHttp ? { internalMemory: true } : {}) });
          if (attemptNumber > 1) counters.retrySignals += 1;
          const requestEffectsPossible = requestMayRunExternalEffects(payload, {
            sourceDocument: prepared?.sourceBased ? prepared.inspected.sourceDocument : undefined,
          });
          const ordinary = managedRecovery && !compactionRequest && !isInternalMemoryHttp && !hasRequestCompactionTrigger(payload);
          const outcome = await executeTurnAttempt({ requestBody, downstream, headers: httpHeaders, method: "POST",
            requestEffectsPossible, deferNativeToolHandoff: true, knownFunctions,
            httpHandoffDeclarations: ordinary && !requestEffectsPossible && context.durableToolReceipts
              ? httpToolHandoffDeclarations(payload) : null,
            beforeUpstreamRequest: flushRecoveryPending, observeDirectHttpTransmission,
            targetUrl: new URL(pathname, upstreamOrigin), firstProgressTimeoutMs, progressIdleTimeoutMs,
            reasoningProgressIdleTimeoutMs, toolInputProgressIdleTimeoutMs: progressIdleTimeoutMs,
            compactionAttemptTimeoutMs, compactionRequest, preserveUpstreamFailure: compactionRequest || ordinary,
            toolPreparationGraceMs, bufferedToolIdentityHashes, bufferedToolPreparationGraceMs,
            adaptiveRegistry, adaptiveKey: null, adaptiveWaitLimitMs, consecutiveWaitLimitMs,
            priorWaitState: compactionRequest || isInternalMemoryHttp ? undefined : context.nativeHttpWaitState,
            uploadAllowanceMs: compactionRequest ? 0 : requestUploadAllowanceMs(bytes, uploadAllowanceMsPerMiB, maxUploadAllowanceMs),
            uploadAllowanceMsPerMiB, maxUploadAllowanceMs, upstreamIdleTimeoutMs, adaptiveStreamMinSpanMs,
            ...(isInternalMemoryHttp ? { finalAttempt: true } : {}),
            maxBufferedResponseBytes, requestState: state, nativeAttempt: attemptNumber,
            onEvent: event => nativeEvent({ ...event, operationId, transport: "http", attemptNumber,
              ...(isInternalMemoryHttp ? { internalMemory: true } : {}) }) });
          if (!compactionRequest && !isInternalMemoryHttp) context.nativeHttpWaitState = mergeRequestWaitState(context.nativeHttpWaitState, outcome);
          nativeEvent({ type: "native_http_attempt_finished", operationId, attemptNumber, kind: outcome.kind,
            reason: outcome.reason, acceptance: outcome.policy?.acceptance, requestTransmissionState: outcome.requestTransmissionState,
            ...(isInternalMemoryHttp ? { internalMemory: true } : {}) });
          const enrichedOutcome = isInternalMemoryHttp && state.internalMemoryToolOutput
            ? { ...outcome, deliveredExecutableToolDone: true } : outcome;
          if (compactionRequest && enrichedOutcome.upstreamFailureEvent) {
            const upstreamError = enrichedOutcome.upstreamFailureEvent.response?.error ?? enrichedOutcome.upstreamFailureEvent.error;
            if (upstreamError && typeof upstreamError === "object" && !Array.isArray(upstreamError)) return { ...enrichedOutcome, upstreamError };
          }
          return enrichedOutcome;
        } finally {
          signal.removeEventListener("abort", cancel);
          await requestBody.releaseUnused();
        }
      },
      releaseSession: sessionKey => incrementalTransport.invalidate(sessionKey, "native_connection_closed"),
      upstreamUrl: incrementalUpstreamUrl.href, isClosing: () => draining, onEvent: nativeEvent,
      nativeWsRetryOptions: options.nativeWsRetryOptions,
      websocketCapacity, deferWebsocket,
      managedRecovery, managedRetryBaseMs, maxNetworkRetries, recoveryWaitLimitMs: adaptiveWaitLimitMs,
      getOperation: operationId => incrementalTransport.getOperation?.(operationId),
      onRecoveryState(event) {
        const { threadId, turnId, ...fields } = event;
        nativeEvent(fields);
        try { options.onRecoveryState?.(event); } catch { nativeEvent({ type: "recovery_state_observer_failed", operationId: event.operationId }); }
      },
      maxPayload: maxDecodedRequestBytes, maxConnections: incrementalTransport.status().maxSessions,
      admissionWaitingByteLimit: maxTotalRequestBytes,
      reserveAdmissionBytes: ({ bytes } = {}) => {
        const lease = requestBufferBudget.lease();
        const reservedBytes = Number.isSafeInteger(bytes) && bytes >= 0 ? bytes * 2 : NaN;
        if (!Number.isSafeInteger(reservedBytes) || !lease.reserve(reservedBytes)) {
          lease.release();
          throw Object.assign(new Error("Native request buffer is full"), { code: "NATIVE_WS_BUFFER_CAPACITY", httpStatus: 503,
            requestAccepted: false, operationAcceptance: "not_sent", requestTransmissionState: "not_sent" });
        }
        return lease;
      },
      onPacketSending: packet => {
        if (nativeActive.has(packet.operationId) && packet.inheritedUpload !== true && packet.newlySentBytes > 0) flushRecoveryPending();
        nativeEvent({ type: "native_ws_packet_sending", operationId: packet.operationId, generation: packet.generation,
          sequence: packet.sequence, wireBytes: packet.wireBytes, warm: packet.warm, cacheDecision: packet.cacheDecision });
        return requestUploadAllowanceMs(packet.wireBytes, uploadAllowanceMsPerMiB, maxUploadAllowanceMs);
      },
      onPreparationProgress: progress => nativeEvent({ type: "native_ws_preparation_progress", ...progress }),
      onUploadProgress: progress => nativeEvent({ type: "native_ws_upload_progress", ...progress }),
      onConnectionClosed: ({ connectionToken }) => internalMemory.revoke({ connectionToken }),
      onRequestStart: async ({ metadata, payload, prepared, headers, bytes, operationId, connectionToken, connectionId, requestPath, admissionLease,
        internalMemorySourceDocument, internalMemoryPayloadSourceMode, signal, replayNoticeScope }) => {
        const lease = prepared?.lease ?? admissionLease ?? requestBufferBudget.lease();
        if (!prepared?.lease && !admissionLease && !lease.reserve(bytes * 2)) {
          lease.release();
          throw Object.assign(new Error("Native request buffer is full"), { code: "NATIVE_WS_BUFFER_CAPACITY", httpStatus: 503 });
        }
        let nativeRequestValidation = null;
        try {
        if (connectionToken !== undefined && classifyInternalMemoryPrewarmRequest(payload)) {
          internalMemory.claimPrewarm({ connectionToken, socketId: connectionId, requestPath, payload });
          nativeActive.set(operationId, { threadId: metadata.thread_id, turnId: metadata.turn_id });
          return { key: null, lease, operationId, internalMemoryPrewarm: true };
        }
        const descriptor = classifyInternalMemoryRequest(payload, headers);
        if (connectionToken !== undefined || descriptor) {
          const sourceDocument = internalMemorySourceDocument !== undefined
            ? internalMemorySourceDocument
            : (prepared?.sourceBased ? prepared.inspected.sourceDocument : null);
          if (sourceDocument) await internalMemoryPayloadSha256FromDocument(sourceDocument, { signal });
          const payloadSourceMode = internalMemoryPayloadSourceMode
            ?? (sourceDocument ? "source_document" : prepared ? "materialized_source" : "inline");
          const context = internalMemory.claim({ connectionToken, socketId: connectionId, requestPath, payload, headers,
            sourceDocument, payloadSourceMode });
          nativeActive.set(operationId, { threadId: context.bindingKey, turnId: context.nativeTurnId, internalMemory: true });
          return { key: null, lease, operationId, internalMemory: context };
        }
        if (payload.generate === false) {
          nativeActive.set(operationId, { threadId: metadata.thread_id, turnId: metadata.turn_id });
          return { key: null, lease, operationId };
        }
        const identity = classifyCodexModelRequest({ method: "POST", url: "/v1/responses", headers });
        const key = attemptKey(identity);
        if (!identity.guarded || !key || identity.threadId !== metadata.thread_id) {
          throw Object.assign(new Error("Native request identity is missing"), { code: "NATIVE_WS_IDENTITY_REQUIRED" });
        }
        if (recoveryHandoff.blocked(identity.threadId)) {
          throw Object.assign(new Error("Thread handoff is pending"), { code: "NATIVE_WS_HANDOFF_PENDING", httpStatus: 503 });
        }
        nativeRequestValidation = Object.freeze({ kind: "turn", threadId: identity.threadId,
          turnId: identity.turnId, operationId });
        recoveryHandoff.noteRequest(identity.threadId);
        flushRecoveryPending();
        await operationLedger?.prepareSource(key, payload, attemptKey({ ...identity, requestKind: "turn" }));
        flushRecoveryPending();
        const recordSafetyNoticePresentation = operationLedger?.begin(key, payload, replayNoticeScope);
        const compactionTicket = operationLedger?.captureCompaction(attemptKey({ ...identity, requestKind: "turn" }), key, payload);
        nativeActive.set(operationId, { threadId: identity.threadId, turnId: identity.turnId });
        return { key, lease, operationId, compactionTicket, recordSafetyNoticePresentation,
          durableToolReceipts: typeof options.onOperationStateChange === "function" };
        } catch (error) {
          if (!admissionLease) lease.release();
          if (nativeRequestValidation && error && typeof error === "object") {
            const failure = new Error("Native request initialization failed", { cause: error });
            const descriptors = Object.getOwnPropertyDescriptors(error);
            delete descriptors.nativeRequestValidation;
            Object.defineProperties(failure, descriptors);
            Object.defineProperty(failure, "nativeRequestValidation", { value: nativeRequestValidation });
            throw failure;
          }
          throw error;
        }
      },
      onToolDone: ({ context, item }) => {
        if (context?.internalMemory) internalMemory.recordTool(context.internalMemory, item);
        else if (context?.key) return operationLedger?.recordTool(context.key, item) === true;
        return false;
      },
      onRequestEnd: ({ context, kind, error, event, deliveredExecutableToolDone, progressObserved, requestStarted, httpOutcome,
        requiresReconciliation, reconciliationAcceptance, clientContinuationItems, clientContinuationInput, toolHandoff }) => {
        if (!context) return;
        try {
        if (!context.key && !context.internalMemory) return;
        const policy = ["completed", "cancelled", "interrupted"].includes(kind) ? null : httpOutcome?.policy ?? classifyModelFailure({
          source: event ? "sse" : "transport", code: error?.code ?? event?.error?.code ?? event?.response?.error?.code,
          statusCode: error?.httpStatus ?? event?.status ?? event?.response?.error?.status,
          message: error?.upstreamFailureSignals ?? error?.upstreamError ?? responseFailureSignals(event),
          operationAcceptance: error?.operationAcceptance, requestTransmissionState: error?.requestTransmissionState,
          ...(context.internalMemory ? { requestAccepted: error?.requestAccepted } : {}),
          progressObserved, toolDelivered: deliveredExecutableToolDone, wsCloseCode: error?.closeCode,
        });
        if (context.internalMemory) return internalMemory.settle(context.internalMemory, { kind, policy,
          progressObserved: Boolean(progressObserved || httpOutcome?.progressObserved),
          requestStarted,
          deliveredExecutableToolDone: Boolean(deliveredExecutableToolDone || httpOutcome?.deliveredExecutableToolDone),
          toolItemTypes: httpOutcome?.toolItemTypes,
          sawReplayUnsafeContent: httpOutcome?.sawReplayUnsafeContent,
          sawSubstantiveWork: httpOutcome?.sawSubstantiveWork,
          event, responseId: event?.response?.id });
        else {
           const retainUnresolved = evaluateStopOrReconciliationBoundary({ completed: kind === "completed",
             existingProtection: kind !== "completed" && requiresReconciliation === true
               && ["accepted", "unknown"].includes(reconciliationAcceptance) }).requiresReconciliation;
           const outcome = { kind: kind === "interrupted" && !retainUnresolved ? "completed" : kind,
            policy: retainUnresolved ? { ...policy, acceptance: reconciliationAcceptance, retryable: false } : policy,
            requiresReconciliation: retainUnresolved, deliveredExecutableToolDone, responseId: event?.response?.id,
            clientContinuationItems, clientContinuationInput, toolHandoff };
          if (context.compactionTicket) {
            if (operationLedger?.settleCompaction(context.compactionTicket, context.key, outcome, event)) {
              nativeEvent({ type: "compaction_continuity_recorded", operationId: context.operationId });
            }
          } else if (outcome.kind === "completed") settleCompletedRecovery(context.key, () => operationLedger?.settle(context.key, outcome));
          else operationLedger?.settle(context.key, outcome);
        }
        } finally {
          rememberRecentNativeActive(context.operationId, nativeActive.get(context.operationId));
          nativeActive.delete(context.operationId);
          context.lease.release();
        }
      },
    }) : null;
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  return {
    prepareInternalMemoryConnection(input) {
      if (draining) throw Object.assign(new Error("INTERNAL_MEMORY_DRAINING"), { code: "INTERNAL_MEMORY_DRAINING", httpStatus: 503, statusCode: 503 });
      return internalMemory.prepareConnection(input);
    },
    authorizeInternalMemoryRequest(input) {
      if (draining) throw Object.assign(new Error("INTERNAL_MEMORY_DRAINING"), { code: "INTERNAL_MEMORY_DRAINING", httpStatus: 503, statusCode: 503 });
      return internalMemory.authorize(input);
    },
    revokeInternalMemoryConnection(input) { return internalMemory.revoke(input); },
    internalMemoryStatus() { return internalMemory.status(); },
    cancelNativeTurn({ threadId, turnId }) {
      let cancelledRequests = 0;
      if (typeof threadId !== "string" || !threadId || typeof turnId !== "string" || !turnId) return { cancelledRequests };
      for (const state of active.values()) {
        if (state.threadId !== threadId || state.turnId !== turnId) continue;
        state.cancelled = true;
        state.inspectionAbort.abort();
        state.currentAbort?.();
        state.abortDownstream();
        cancelledRequests += 1;
      }
      nativeWebSockets?.cancelTurn({ threadId, turnId });
      incrementalTransport?.cancelTurn?.({ threadId, turnId });
      return { cancelledRequests };
    },
    continueWithHttp({ threadId, turnId, requestId }) {
      const state = [...active.values()].find(item => item.threadId === threadId && item.turnId === turnId
        && (!requestId || item.requestId === requestId));
      return { accepted: state?.recoveryControl?.continueHttp() === true };
    },
    recoveryStates() {
      return [...active.values()].filter(state => state.recoveryWait).map(state => ({
        requestId: state.requestId, threadId: state.threadId, turnId: state.turnId,
        requestKind: state.requestKind, ...state.recoveryWait,
      })).concat(nativeWebSockets?.recoveryStates() ?? []);
    },
    prepareThreadHandoff(threadId) { return recoveryHandoff.prepare(threadId); },
    cancelThreadHandoff(threadId, token) { return recoveryHandoff.cancel(threadId, token); },
    acceptThreadHandoff(snapshot) { return recoveryHandoff.accept(snapshot); },
    async start() {
      if (server.listening) return this.status();
      try {
        if (operationLedger?.persistIfPruned?.()) {
          onEvent({ type: "operation_ledger_startup_pruned_persisted", remaining: operationLedger.status().protectedOperations });
        }
      } catch {}
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      return this.status();
    },
    async stop() {
      draining = true;
      for (const state of active.values()) {
        state.cancelled = true;
        state.inspectionAbort.abort();
        state.currentAbort?.();
      }
      await requestInspector.close();
      await Promise.allSettled([...bodyPreparations]);
      await nativeWebSockets?.close();
      internalMemory.close();
      await incrementalTransport?.close?.();
      if (!server.listening) return;
      const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections?.();
      await closed;
      while (bodyCleanups.size) await Promise.allSettled([...bodyCleanups]);
    },
    beginDrain() {
      draining = true;
      return this.status();
    },
    status() {
      const address = server.address();
      return {
        running: server.listening,
        pid: process.pid,
        instanceToken,
        implementationVersion: IMPLEMENTATION_VERSION,
        localAdmissionProofVersion: 1,
        draining,
        contextControlFunctions: [...CONTEXT_CONTROL_FUNCTION_NAMES],
        host,
        port: typeof address === "object" && address ? address.port : port,
        upstreamOrigin: upstreamOrigin.origin,
        activeRequests: active.size + (nativeWebSockets?.status().activeRequests ?? 0),
        operationLedger: operationLedger?.status() ?? null,
        recoveryPersistence: { pending: recoveryHandoff.pending(), pendingSettlements: pendingRecoverySettlements.size },
        internalMemory: internalMemory.status(),
        managedRecovery,
        recoveryWaitingRequests: [...active.values()].filter(state => state.recoveryWait?.phase === "waiting").length
          + (nativeWebSockets?.recoveryStates().filter(state => state.phase === "waiting").length ?? 0),
        unresolvedOperations: [...waitTerminals.values()].filter(state => ["unknown", "accepted"].includes(state.acceptance) && !(state.updatedAt >= 1_577_836_800_000 && state.updatedAt < Date.now() - Math.max(attemptStateTtlMs, 24 * 60 * 60_000))).length,
        incrementalTransport: incrementalTransport?.status?.() ?? null,
        nativeWebSockets: nativeWebSockets?.status() ?? null,
        attemptChains: attempts.size,
        firstProgressTimeoutMs,
        firstLastProgressTimeoutMs,
        rapidRetryMinimumMs,
        fastRetryThresholdMs,
        fastRetryDelayMs,
        retryFirstProgressTimeoutMs,
        uploadAllowanceMsPerMiB,
        maxUploadAllowanceMs,
        progressIdleTimeoutMs,
        reasoningProgressIdleTimeoutMs,
        compactionAttemptTimeoutMs,
        adaptiveWaitLimitMs,
        consecutiveWaitLimitMs,
        upstreamIdleTimeoutMs,
        adaptiveDelivery: adaptiveRegistry.summary(),
        maxConsecutiveAttempts,
        maxLocalToolAttempts: Math.min(MAX_LOCAL_TOOL_ATTEMPTS, maxConsecutiveAttempts),
        retryDelaysMs: [...retryDelaysMs],
        maxBufferedRequestBytes,
        maxDecodedRequestBytes,
        requestBuffer: requestBufferBudget.status(),
        requestInspection: requestInspector.status(),
        maxBufferedResponseBytes,
        counters: { ...counters },
        toolPreparationGraceMs,
        bufferedToolPreparationGraceMs,
        bufferedToolProfileCount: bufferedToolIdentityHashes.length,
      };
    },
    server,
  };
}
