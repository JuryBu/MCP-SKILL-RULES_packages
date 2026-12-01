import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AntigravityLsTransport } from "./vendor/transports/antigravity-ls.mjs";
import { withLinkedAbortSignal } from "./vendor/abort-signal.mjs";

export const BRIDGE_PROTOCOL_VERSION = 1;
export const BRIDGE_CONTRACT_REVISION = "1.1";
export const MAX_PROMPT_UTF8_BYTES = 5800;
export const MAX_STDIN_UTF8_BYTES = 64 * 1024;
export const DEFAULT_TIMEOUT_MS = 8000;
export const MAX_TIMEOUT_MS = 25000;
export const COLD_ACTIVATE_PORT_TIMEOUT_MS = 2500;
export const QUERY_WINDOW_LADDER = Object.freeze([500, 128, 32, 8]);
export const QUERY_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const VERIFY_CID_WINDOW_LADDER = Object.freeze([128, 64, 32, 16, 8]);
export const VERIFY_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const VERIFY_SINGLE_STEP_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_VERIFIED_TEXT_UTF8_BYTES = 4096;

const LS_SERVICE = "exa.language_server_pb.LanguageServerService";

export const DELIVERY_STRATEGIES = Object.freeze({
  next_model_boundary: "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION",
  when_idle: "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE",
});

const USER_INPUT_TYPES = new Set(["user_input", "CORTEX_STEP_TYPE_USER_INPUT"]);
const DISALLOWED_APPROVAL_PREFIXES = [
  "这条消息来自「",
  "【外部代理协作",
  "[WECHAT_DOCS_WAKE]",
  "[TDOCS_MONITOR_WAKE]",
];
const DISALLOWED_APPROVAL_PROTOCOL_MARKERS = [
  "[COMMUNICATION_CORE message_id=",
];
const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function nonEmptyString(value, field, maxBytes = 256) {
  if (typeof value !== "string") {
    throw bridgeInputError("INVALID_INPUT", `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) {
    throw bridgeInputError("INVALID_INPUT", `${field} must be a non-empty string without leading/trailing whitespace`);
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw bridgeInputError("INVALID_INPUT", `${field} exceeds ${maxBytes} UTF-8 bytes`);
  }
  return value;
}

function parseTimeoutMs(value) {
  if (value === undefined || value === null) return DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 500 || value > MAX_TIMEOUT_MS) {
    throw bridgeInputError("INVALID_INPUT", `timeout_ms must be an integer between 500 and ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

function parseIsoWithTimezoneMs(value) {
  if (typeof value !== "string" || !ISO_TZ_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  // Cut cleanly on UTF-8 character boundary
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

function bridgeInputError(code, message) {
  const err = new Error(message);
  err.bridgeCode = code;
  return err;
}

function safeErrorCode(error, fallback = "LS_UNAVAILABLE") {
  if (error?.bridgeCode && typeof error.bridgeCode === "string") return error.bridgeCode;
  if (error?.code && typeof error.code === "string") return error.code.toUpperCase();
  return fallback;
}

function isUserInputStep(step) {
  return Boolean(
    step && typeof step === "object" && (
      USER_INPUT_TYPES.has(step.type)
      || Object.hasOwn(step, "user_input")
      || Object.hasOwn(step, "userInput")
    ),
  );
}

/**
 * Canonical text extraction for raw Antigravity userInput objects.
 * Preserves exact segment concatenation as authored by the user without injecting
 * artificial newlines between inline @item references.
 */
export function extractRawUserInputText(userInput) {
  if (!userInput || typeof userInput !== "object") return "";
  if (typeof userInput.text === "string") return userInput.text;
  if (Array.isArray(userInput.items)) {
    return userInput.items
      .map((item) => (item && typeof item.text === "string" ? item.text : ""))
      .join("");
  }
  return "";
}

function extractRawStepIdentity(step) {
  const meta = isPlainObject(step?.metadata) ? step.metadata : null;
  const info = isPlainObject(meta?.sourceTrajectoryStepInfo) ? meta.sourceTrajectoryStepInfo : null;
  return { meta, info };
}

function matchesQueryStepIdentity(step, conversationId) {
  // Support both raw GetCascadeTrajectorySteps and compacted step shapes (e.g. unit tests).
  // Note: Antigravity rotates trajectoryId on conversation compaction while cascadeId stays invariant.
  const { info } = extractRawStepIdentity(step);
  if (info) {
    if (info.cascadeId !== undefined && info.cascadeId !== null && info.cascadeId !== conversationId) return false;
    return true;
  }
  if (typeof step?.cascade_id === "string" && step.cascade_id !== conversationId) return false;
  return true;
}

/**
 * Stream GetCascadeTrajectorySteps and parse ONLY the first element of `steps[0]`,
 * then immediately cancel the HTTP response body. Keeps memory in the low KB range
 * even when verifying an early step on a 20,000-step / 50 MiB conversation.
 */
export async function fetchSingleStepStreaming(transport, endpoint, cascadeId, stepOffset, signal, maxBytes = VERIFY_SINGLE_STEP_MAX_BYTES) {
  // Fallback for mock transports in unit tests that do not expose fetchImpl
  if (typeof transport.fetchImpl !== "function") {
    const rawBody = await transport.request(
      endpoint,
      "GetCascadeTrajectorySteps",
      { cascadeId, stepOffset },
      signal,
      { maxResponseBytes: maxBytes },
    );
    const steps = Array.isArray(rawBody?.steps) ? rawBody.steps : [];
    return steps.length > 0 ? [steps[0]] : [];
  }

  if (transport.closed || signal?.aborted) {
    throw bridgeInputError("LS_CANCELLED", "operation cancelled before streaming step");
  }
  const linkedSignals = [signal];
  if (transport.closeController?.signal) linkedSignals.push(transport.closeController.signal);
  return await withLinkedAbortSignal({ signals: linkedSignals }, async ({ signal: streamSignal }) => {
    let response;
    try {
      response = await transport.fetchImpl(`http://127.0.0.1:${endpoint.port}/${LS_SERVICE}/GetCascadeTrajectorySteps`, {
        method: "POST",
        redirect: "error",
        signal: streamSignal,
        headers: {
          "content-type": "application/json",
          "x-codeium-csrf-token": endpoint.csrf,
        },
        body: JSON.stringify({ cascadeId, stepOffset }),
      });
    } catch (error) {
      if (streamSignal?.aborted || error?.name === "AbortError") {
        throw bridgeInputError("LS_CANCELLED", "streaming step fetch cancelled or timed out");
      }
      throw error;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw bridgeInputError("LS_HTTP_ERROR", `GetCascadeTrajectorySteps returned HTTP ${response.status}`);
    }
    const reader = response.body?.getReader();
    if (!reader) return [];

    const decoder = new TextDecoder("utf8");
    let bytesRead = 0;
    let state = "seek_steps_key";
    let buffer = "";
    let inString = false;
    let escaped = false;
    let depth = 0;
    let objStart = -1;
    let scanPos = 0;

    try {
      while (true) {
        if (streamSignal?.aborted || transport.closed) {
          throw bridgeInputError("LS_CANCELLED", "operation cancelled while streaming step");
        }
        const { done, value } = await reader.read();
        if (done) break;
        bytesRead += value.byteLength;
        if (bytesRead > maxBytes) {
          throw bridgeInputError("LS_RESPONSE_TOO_LARGE", `single step exceeded ${maxBytes} bytes`);
        }
        buffer += decoder.decode(value, { stream: true });

        if (state === "seek_steps_key") {
          const m = /"steps"\s*:\s*\[/.exec(buffer);
          if (!m) {
            // Keep small tail in case `"steps":[` spans chunk boundary
            if (buffer.length > 32) buffer = buffer.slice(-32);
            continue;
          }
          buffer = buffer.slice(m.index + m[0].length);
          scanPos = 0;
          state = "seek_first_obj";
        }

        if (state === "seek_first_obj") {
          while (scanPos < buffer.length && /\s/.test(buffer[scanPos])) scanPos += 1;
          if (scanPos >= buffer.length) continue;
          if (buffer[scanPos] === "]") {
            return [];
          }
          if (buffer[scanPos] !== "{") {
            throw bridgeInputError("LS_INVALID_JSON", "expected object at steps[0]");
          }
          objStart = scanPos;
          depth = 0;
          inString = false;
          escaped = false;
          state = "read_first_obj";
        }

        if (state === "read_first_obj") {
          while (scanPos < buffer.length) {
            const ch = buffer[scanPos];
            scanPos += 1;
            if (inString) {
              if (escaped) {
                escaped = false;
              } else if (ch === "\\") {
                escaped = true;
              } else if (ch === '"') {
                inString = false;
              }
            } else if (ch === '"') {
              inString = true;
            } else if (ch === "{") {
              depth += 1;
            } else if (ch === "}") {
              depth -= 1;
              if (depth === 0) {
                const firstJson = buffer.slice(objStart, scanPos);
                let parsed;
                try {
                  parsed = JSON.parse(firstJson);
                } catch {
                  throw bridgeInputError("LS_INVALID_JSON", "failed to parse streamed steps[0]");
                }
                return [parsed];
              }
            }
          }
        }
      }

      // Flush decoder on natural EOF (e.g. empty steps `{}`)
      buffer += decoder.decode();
      if (state === "seek_steps_key") {
        try {
          const full = buffer.trim() ? JSON.parse(buffer) : {};
          return Array.isArray(full?.steps) && full.steps.length > 0 ? [full.steps[0]] : [];
        } catch {
          return [];
        }
      }
      return [];
    } catch (error) {
      if (streamSignal?.aborted || error?.name === "AbortError") {
        throw bridgeInputError("LS_CANCELLED", "streaming step read cancelled or timed out");
      }
      throw error;
    } finally {
      await reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // ignore if already released
      }
    }
  });
}

/**
 * Resolve target Antigravity conversation, with cold-conversation lazy activation
 * via GetCascadeTrajectoryGeneratorMetadata (discardBody: true) when not in the
 * hot 50-entry trajectory index and exceeding the 2000-step persisted fallback.
 * Propagates cancellation/timeouts faithfully and bounds each activation port probe.
 */
async function resolveWithColdFallback(transport, target, { signal }) {
  if (signal?.aborted) {
    throw bridgeInputError("LS_CANCELLED", "operation cancelled before resolve");
  }
  try {
    return await transport.resolve(target, { signal });
  } catch (firstError) {
    if (signal?.aborted) {
      throw bridgeInputError("LS_CANCELLED", "operation cancelled during resolve");
    }
    const code = safeErrorCode(firstError);
    if (code !== "LS_TARGET_UNAVAILABLE" || typeof transport.discover !== "function" || typeof transport.request !== "function") {
      throw firstError;
    }
    const candidates = await transport.discover({ signal });
    if (signal?.aborted) {
      throw bridgeInputError("LS_CANCELLED", "operation cancelled after discover");
    }
    let activated = false;
    for (const candidate of candidates || []) {
      for (const port of candidate.ports || []) {
        if (signal?.aborted) {
          throw bridgeInputError("LS_CANCELLED", "operation cancelled during cold activation");
        }
        const endpoint = { pid: candidate.pid, csrf: candidate.csrf, port, ls_ports: candidate.ports };
        try {
          await withLinkedAbortSignal({ signals: [signal], timeoutMs: COLD_ACTIVATE_PORT_TIMEOUT_MS }, ({ signal: portSignal }) =>
            transport.request(
              endpoint,
              "GetCascadeTrajectoryGeneratorMetadata",
              { cascadeId: target.conversation_id },
              portSignal,
              { discardBody: true },
            ),
          );
          activated = true;
          break;
        } catch {
          if (signal?.aborted) {
            throw bridgeInputError("LS_CANCELLED", "operation cancelled during cold activation");
          }
          // Try next port/candidate
        }
      }
      if (activated) break;
    }
    if (signal?.aborted) {
      throw bridgeInputError("LS_CANCELLED", "operation cancelled after cold activation");
    }
    if (!activated) throw firstError;
    return await transport.resolve(target, { signal });
  }
}

export function createAntigravityBridge({ transportFactory } = {}) {
  const makeTransport = transportFactory || ((timeoutMs) => new AntigravityLsTransport({ timeoutMs }));

  async function handleHealth(req) {
    const timeoutMs = parseTimeoutMs(req.timeout_ms);
    const transport = makeTransport(timeoutMs);
    try {
      const info = await withLinkedAbortSignal({ timeoutMs }, ({ signal }) =>
        transport.describeHost({ signal }),
      );
      const online = info?.host_online === true;
      return {
        ok: true,
        protocol_version: BRIDGE_PROTOCOL_VERSION,
        op: "health",
        host: "antigravity",
        ready: online,
        host_online: online,
        instance_count: Number.isInteger(info?.instance_count) ? info.instance_count : 0,
        responding_pid: Number.isInteger(info?.responding_pid) ? info.responding_pid : null,
        error_code: online ? null : (info?.code ? String(info.code).toUpperCase() : "LS_UNAVAILABLE"),
      };
    } catch (error) {
      return {
        ok: true,
        protocol_version: BRIDGE_PROTOCOL_VERSION,
        op: "health",
        host: "antigravity",
        ready: false,
        host_online: false,
        instance_count: 0,
        responding_pid: null,
        error_code: safeErrorCode(error, "LS_UNAVAILABLE"),
      };
    } finally {
      await Promise.resolve(transport.close()).catch(() => {});
    }
  }

  async function handleDeliver(req) {
    const conversationId = nonEmptyString(req.conversation_id, "conversation_id", 256);
    const notificationId = nonEmptyString(req.notification_id, "notification_id", 256);
    if (typeof req.prompt !== "string" || !req.prompt.trim()) {
      throw bridgeInputError("INVALID_INPUT", "prompt must be a non-empty string");
    }
    if (Buffer.byteLength(req.prompt, "utf8") > MAX_PROMPT_UTF8_BYTES) {
      throw bridgeInputError("PROMPT_TOO_LARGE", `prompt exceeds ${MAX_PROMPT_UTF8_BYTES} UTF-8 bytes`);
    }
    if (req.message_visibility !== undefined && req.message_visibility !== null) {
      const vis = String(req.message_visibility).trim().toLowerCase();
      if (vis === "hidden") {
        return {
          ok: true,
          protocol_version: BRIDGE_PROTOCOL_VERSION,
          op: "deliver",
          host: "antigravity",
          outcome: "rejected_permanent",
          retryable: false,
          request_sent: false,
          error_code: "UNSUPPORTED_VISIBILITY_HIDDEN",
          reason: "Antigravity native injection does not support hidden visibility",
        };
      }
      if (vis !== "visible") {
        throw bridgeInputError("INVALID_INPUT", "message_visibility must be visible when provided for antigravity");
      }
    }
    const policy = req.delivery_policy === undefined || req.delivery_policy === null
      ? "next_model_boundary"
      : String(req.delivery_policy).trim();
    if (!Object.hasOwn(DELIVERY_STRATEGIES, policy)) {
      throw bridgeInputError("INVALID_INPUT", `unsupported delivery_policy: ${policy}`);
    }
    const timeoutMs = parseTimeoutMs(req.timeout_ms);
    const transport = makeTransport(timeoutMs);
    const target = { conversation_id: conversationId };

    let requestSent = false;
    try {
      return await withLinkedAbortSignal({ timeoutMs }, async ({ signal }) => {
        let resolved;
        try {
          resolved = await resolveWithColdFallback(transport, target, { signal });
        } catch (error) {
          const code = safeErrorCode(error, "LS_UNAVAILABLE");
          const isBusy = code === "LS_UNAVAILABLE"
            || code === "LS_DISCOVERY_FAILED"
            || code === "LS_CANCELLED"
            || code === "LS_TIMEOUT";
          return {
            ok: true,
            protocol_version: BRIDGE_PROTOCOL_VERSION,
            op: "deliver",
            host: "antigravity",
            outcome: isBusy ? "busy" : "failed_before_send",
            retryable: true,
            request_sent: false,
            error_code: code,
            reason: isBusy ? "antigravity_host_unavailable" : "antigravity_target_not_resolved",
          };
        }

        const desc = resolved?.description;
        const endpoint = resolved?.endpoint;
        if (desc?.cascade_id !== conversationId) {
          return {
            ok: true,
            protocol_version: BRIDGE_PROTOCOL_VERSION,
            op: "deliver",
            host: "antigravity",
            outcome: "rejected_permanent",
            retryable: false,
            request_sent: false,
            error_code: "CASCADE_ID_MISMATCH",
            reason: "resolved cascade_id did not match conversation_id",
          };
        }
        if (!endpoint || signal.aborted || transport.closed) {
          return {
            ok: true,
            protocol_version: BRIDGE_PROTOCOL_VERSION,
            op: "deliver",
            host: "antigravity",
            outcome: "busy",
            retryable: true,
            request_sent: false,
            error_code: signal.aborted ? "LS_CANCELLED" : "LS_ENDPOINT_MISSING",
            reason: "transport_unavailable_before_send",
          };
        }

        // Explicitly omit cascadeConfig to preserve target conversation model & tool permissions
        const payload = {
          cascadeId: conversationId,
          items: [{ text: req.prompt }],
          clientMessageId: notificationId,
          deliveryStrategy: DELIVERY_STRATEGIES[policy],
          blocking: false,
        };

        try {
          // Reuse already-resolved endpoint directly (eliminates redundant second resolve() / powershell.exe)
          requestSent = true;
          const response = await transport.request(endpoint, "SendUserCascadeMessage", payload, signal);
          if (!response || typeof response !== "object" || Array.isArray(response)) {
            return {
              ok: true,
              protocol_version: BRIDGE_PROTOCOL_VERSION,
              op: "deliver",
              host: "antigravity",
              outcome: "unknown",
              retryable: false,
              request_sent: true,
              error_code: "MISSING_TRANSPORT_RESULT",
              reason: "SendUserCascadeMessage returned non-object response",
            };
          }
          return {
            ok: true,
            protocol_version: BRIDGE_PROTOCOL_VERSION,
            op: "deliver",
            host: "antigravity",
            outcome: "accepted",
            retryable: false,
            request_sent: true,
            evidence: "transport",
            visibility: "visible",
            delivery_policy: policy,
            cascade_id: desc.cascade_id,
            trajectory_id: desc.trajectory_id || null,
            step_count_before: Number.isInteger(desc.step_count) ? desc.step_count : null,
            notification_id: notificationId,
            error_code: null,
          };
        } catch (error) {
          const definitelyNotSent = error?.requestSent === false && !requestSent;
          if (definitelyNotSent) {
            return {
              ok: true,
              protocol_version: BRIDGE_PROTOCOL_VERSION,
              op: "deliver",
              host: "antigravity",
              outcome: "busy",
              retryable: true,
              request_sent: false,
              error_code: safeErrorCode(error, "TRANSPORT_UNAVAILABLE_BEFORE_SEND"),
              reason: "transport_unavailable_before_send",
            };
          }
          return {
            ok: true,
            protocol_version: BRIDGE_PROTOCOL_VERSION,
            op: "deliver",
            host: "antigravity",
            outcome: "unknown",
            retryable: false,
            request_sent: true,
            error_code: safeErrorCode(error, "TRANSPORT_SUBMISSION_UNCONFIRMED"),
            reason: "transport_submission_unconfirmed",
          };
        }
      });
    } finally {
      await Promise.resolve(transport.close()).catch(() => {});
    }
  }

  async function handleQuery(req) {
    const conversationId = nonEmptyString(req.conversation_id, "conversation_id", 256);
    const notificationId = nonEmptyString(req.notification_id, "notification_id", 256);
    // Per v1.1 contract: query matches strictly by client_message_id === notification_id.
    // Text-hash fallback is disabled by default so dynamic prompts (e.g. pending_batch_count) never mismatch or false-match.
    const timeoutMs = parseTimeoutMs(req.timeout_ms);
    const transport = makeTransport(timeoutMs);
    const target = { conversation_id: conversationId };

    try {
      return await withLinkedAbortSignal({ timeoutMs }, async ({ signal }) => {
        let resolved;
        try {
          resolved = await resolveWithColdFallback(transport, target, { signal });
        } catch (error) {
          return {
            ok: true,
            protocol_version: BRIDGE_PROTOCOL_VERSION,
            op: "query",
            host: "antigravity",
            outcome: "unknown",
            error_code: safeErrorCode(error, "TRANSPORT_QUERY_UNAVAILABLE"),
            reason: "transport_query_unavailable",
          };
        }
        const desc = resolved?.description;
        const endpoint = resolved?.endpoint;
        if (!endpoint || desc?.cascade_id !== conversationId || !Number.isSafeInteger(desc.step_count) || desc.step_count < 0) {
          return {
            ok: true,
            protocol_version: BRIDGE_PROTOCOL_VERSION,
            op: "query",
            host: "antigravity",
            outcome: "unknown",
            error_code: "INVALID_TRAJECTORY_METADATA",
            reason: "invalid_trajectory_metadata",
          };
        }

        // Window shrink ladder on LS_RESPONSE_TOO_LARGE (reusing resolved.endpoint, zero extra resolve())
        const windows = [...new Set(QUERY_WINDOW_LADDER.map((w) => Math.max(0, desc.step_count - w)))];
        let rawBody = null;
        let usedOffset = 0;
        let lastError = null;
        for (const offset of windows) {
          if (signal.aborted) {
            lastError = bridgeInputError("LS_CANCELLED", "query cancelled");
            break;
          }
          try {
            rawBody = await transport.request(
              endpoint,
              "GetCascadeTrajectorySteps",
              { cascadeId: conversationId, stepOffset: offset },
              signal,
              { maxResponseBytes: QUERY_MAX_RESPONSE_BYTES },
            );
            usedOffset = offset;
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            if (safeErrorCode(error) !== "LS_RESPONSE_TOO_LARGE" || signal.aborted) {
              break;
            }
          }
        }
        if (rawBody === null) {
          return {
            ok: true,
            protocol_version: BRIDGE_PROTOCOL_VERSION,
            op: "query",
            host: "antigravity",
            outcome: "unknown",
            error_code: safeErrorCode(lastError, "TRANSPORT_QUERY_UNAVAILABLE"),
            reason: "transport_query_unavailable",
          };
        }

        const rawSteps = Array.isArray(rawBody?.steps) ? rawBody.steps : [];
        const maxWindow = QUERY_WINDOW_LADDER[0];
        const droppedLeading = Math.max(0, rawSteps.length - maxWindow);
        const steps = droppedLeading > 0 ? rawSteps.slice(droppedLeading) : rawSteps;
        const effectiveFromStep = usedOffset + droppedLeading;

        let matched = null;
        let matchedIdx = null;
        let ambiguous = false;
        for (let i = 0; i < steps.length; i += 1) {
          const step = steps[i];
          if (!isUserInputStep(step) || !matchesQueryStepIdentity(step, conversationId)) continue;
          const ui = step.userInput || step.user_input;
          const clientId = ui?.clientMessageId ?? ui?.client_message_id ?? null;
          if (typeof clientId === "string" && clientId.length > 0 && clientId === notificationId) {
            if (matched !== null) {
              ambiguous = true;
              break;
            }
            const { info } = extractRawStepIdentity(step);
            const fallbackIdx = Number.isSafeInteger(step.index) ? step.index : (effectiveFromStep + i);
            matched = step;
            matchedIdx = Number.isSafeInteger(info?.stepIndex) ? info.stepIndex : fallbackIdx;
          }
        }
        if (matched && !ambiguous) {
          return {
            ok: true,
            protocol_version: BRIDGE_PROTOCOL_VERSION,
            op: "query",
            host: "antigravity",
            outcome: "accepted",
            evidence: "trajectory_query",
            cascade_id: desc.cascade_id,
            trajectory_id: desc.trajectory_id || null,
            matched_step_index: matchedIdx,
            checked_from_step: effectiveFromStep,
            checked_step_count: steps.length,
            notification_id: notificationId,
            error_code: null,
          };
        }
        // Per contract: not finding the notification in checked tail steps is ALWAYS unknown, never "not_sent".
        return {
          ok: true,
          protocol_version: BRIDGE_PROTOCOL_VERSION,
          op: "query",
          host: "antigravity",
          outcome: "unknown",
          reason: ambiguous ? "ambiguous_query_match" : "original_input_not_observed",
          checked_from_step: effectiveFromStep,
          checked_step_count: steps.length,
          error_code: null,
        };
      });
    } finally {
      await Promise.resolve(transport.close()).catch(() => {});
    }
  }

  async function handleVerifyOwnerInput(req) {
    const conversationId = nonEmptyString(req.conversation_id, "conversation_id", 256);
    const stepIndex = req.step_index === undefined || req.step_index === null ? null : req.step_index;
    if (stepIndex !== null && (!Number.isInteger(stepIndex) || stepIndex < 0)) {
      throw bridgeInputError("INVALID_INPUT", "step_index must be a non-negative integer");
    }
    const clientMessageId = req.client_message_id === undefined || req.client_message_id === null || req.client_message_id === ""
      ? null
      : nonEmptyString(req.client_message_id, "client_message_id", 256);
    const executionId = req.execution_id === undefined || req.execution_id === null || req.execution_id === ""
      ? null
      : nonEmptyString(req.execution_id, "execution_id", 256);
    const expectedTrajectoryId = req.expected_trajectory_id === undefined || req.expected_trajectory_id === null || req.expected_trajectory_id === ""
      ? null
      : nonEmptyString(req.expected_trajectory_id, "expected_trajectory_id", 256);
    if (stepIndex === null && clientMessageId === null) {
      throw bridgeInputError("INVALID_INPUT", "verify_owner_input requires step_index or client_message_id");
    }
    const expectedSha = req.expected_text_sha256
      ? nonEmptyString(req.expected_text_sha256, "expected_text_sha256", 64).toLowerCase()
      : null;
    if (expectedSha && !/^[a-f0-9]{64}$/.test(expectedSha)) {
      throw bridgeInputError("INVALID_INPUT", "expected_text_sha256 must be a 64-char lowercase hex digest");
    }
    let expectedAuthorizedAtMs = null;
    if (req.expected_authorized_at !== undefined && req.expected_authorized_at !== null && req.expected_authorized_at !== "") {
      const rawAuthAt = nonEmptyString(req.expected_authorized_at, "expected_authorized_at", 64);
      expectedAuthorizedAtMs = parseIsoWithTimezoneMs(rawAuthAt);
      if (expectedAuthorizedAtMs === null) {
        throw bridgeInputError("INVALID_INPUT", "expected_authorized_at must be a valid ISO-8601 timestamp with timezone");
      }
    }

    const timeoutMs = parseTimeoutMs(req.timeout_ms);
    const transport = makeTransport(timeoutMs);
    const target = { conversation_id: conversationId };

    const failVerify = (reason, errorCode = null) => ({
      ok: true,
      protocol_version: BRIDGE_PROTOCOL_VERSION,
      op: "verify_owner_input",
      host: "antigravity",
      verified: false,
      reason,
      error_code: errorCode,
    });

    try {
      return await withLinkedAbortSignal({ timeoutMs }, async ({ signal }) => {
        let resolved;
        try {
          resolved = await resolveWithColdFallback(transport, target, { signal });
        } catch (error) {
          return failVerify("target_conversation_unavailable", safeErrorCode(error, "LS_UNAVAILABLE"));
        }
        const desc = resolved?.description;
        const endpoint = resolved?.endpoint;
        if (!endpoint || desc?.cascade_id !== conversationId || typeof desc?.trajectory_id !== "string" || !desc.trajectory_id) {
          return failVerify("cascade_id_mismatch", "CASCADE_ID_MISMATCH");
        }

        const totalSteps = Number.isInteger(desc.step_count) ? desc.step_count : 0;
        let rawSteps = [];
        let baseOffset = 0;

        if (stepIndex !== null) {
          // Stream ONLY steps[0] at exact stepIndex and cancel the body immediately (KB memory on 20k-step chats)
          baseOffset = stepIndex;
          try {
            rawSteps = await fetchSingleStepStreaming(transport, endpoint, conversationId, stepIndex, signal);
          } catch (error) {
            return failVerify("raw_steps_read_failed", safeErrorCode(error, "LS_UNAVAILABLE"));
          }
        } else {
          // Window shrink ladder when searching by client_message_id without step_index
          const offsets = [...new Set(VERIFY_CID_WINDOW_LADDER.map((w) => Math.max(0, totalSteps - w)))];
          let fetched = null;
          let lastErr = null;
          for (const offset of offsets) {
            if (signal.aborted) {
              lastErr = bridgeInputError("LS_CANCELLED", "verify cancelled");
              break;
            }
            try {
              fetched = await transport.request(
                endpoint,
                "GetCascadeTrajectorySteps",
                { cascadeId: conversationId, stepOffset: offset },
                signal,
                { maxResponseBytes: VERIFY_MAX_RESPONSE_BYTES },
              );
              baseOffset = offset;
              lastErr = null;
              break;
            } catch (error) {
              lastErr = error;
              if (safeErrorCode(error) !== "LS_RESPONSE_TOO_LARGE" || signal.aborted) break;
            }
          }
          if (fetched === null) {
            return failVerify("raw_steps_read_failed", safeErrorCode(lastErr, "LS_UNAVAILABLE"));
          }
          rawSteps = Array.isArray(fetched?.steps) ? fetched.steps : [];
        }

        const matches = [];
        for (let i = 0; i < rawSteps.length; i += 1) {
          const step = rawSteps[i];
          const actualIdx = baseOffset + i;
          if (stepIndex !== null && actualIdx !== stepIndex) continue;
          const ui = step?.userInput || step?.user_input;
          if (!ui || typeof ui !== "object") continue;
          const stepCid = ui.clientMessageId ?? ui.client_message_id ?? null;
          if (clientMessageId !== null && stepCid !== clientMessageId) continue;
          matches.push({ step, actualIdx, ui, stepCid });
          if (stepIndex !== null) break;
        }
        if (matches.length !== 1) {
          return failVerify(matches.length === 0 ? "step_not_found" : "step_ambiguous");
        }

        const { step, actualIdx, ui, stepCid } = matches[0];
        const meta = isPlainObject(step.metadata) ? step.metadata : {};
        const stepType = step.type;
        if (stepType !== "CORTEX_STEP_TYPE_USER_INPUT" && stepType !== "user_input") {
          return failVerify("step_not_user_input");
        }
        if (meta.source !== "CORTEX_STEP_SOURCE_USER_EXPLICIT") {
          return failVerify("step_source_not_user_explicit");
        }

        // Strict sourceTrajectoryStepInfo verification:
        // - cascadeId MUST match conversation_id;
        // - trajectoryId MUST be non-empty (Note: Antigravity rotates trajectoryId across compactions,
        //   so historical pre-compaction steps share cascadeId while carrying an earlier trajectoryId;
        //   if caller supplies expected_trajectory_id it is strictly enforced);
        // - stepIndex MUST match actualIdx (protobuf3 omits stepIndex===0 on step 0).
        const info = isPlainObject(meta.sourceTrajectoryStepInfo) ? meta.sourceTrajectoryStepInfo : null;
        if (!info || info.cascadeId !== conversationId) {
          return failVerify("step_cascade_id_mismatch");
        }
        const stepTrajectoryId = typeof info.trajectoryId === "string" && info.trajectoryId.trim()
          ? info.trajectoryId.trim()
          : null;
        if (!stepTrajectoryId) {
          return failVerify("step_trajectory_id_missing");
        }
        if (expectedTrajectoryId !== null && stepTrajectoryId !== expectedTrajectoryId) {
          return failVerify("step_trajectory_id_mismatch");
        }
        const reportedIdx = info.stepIndex;
        if (actualIdx === 0) {
          if (reportedIdx !== undefined && reportedIdx !== 0) {
            return failVerify("step_index_mismatch");
          }
        } else if (reportedIdx !== actualIdx) {
          return failVerify("step_index_mismatch");
        }

        // Ledger 5-key mandatory non-empty mapping:
        // turn_id = execution_id, message_item_id = client_message_id, authorized_at = created_at (with tz)
        const actualExecutionId = typeof meta.executionId === "string" && meta.executionId.trim()
          ? meta.executionId.trim()
          : null;
        if (!actualExecutionId) {
          return failVerify("missing_execution_id");
        }
        if (executionId !== null && actualExecutionId !== executionId) {
          return failVerify("execution_id_mismatch");
        }

        const actualClientMsgId = typeof stepCid === "string" && stepCid.trim() ? stepCid.trim() : null;
        if (!actualClientMsgId) {
          return failVerify("missing_client_message_id");
        }
        if (clientMessageId !== null && actualClientMsgId !== clientMessageId) {
          return failVerify("client_message_id_mismatch");
        }

        const actualCreatedAt = typeof meta.createdAt === "string" ? meta.createdAt.trim() : null;
        const actualCreatedAtMs = parseIsoWithTimezoneMs(actualCreatedAt);
        if (actualCreatedAtMs === null) {
          return failVerify("invalid_created_at_timezone");
        }
        if (expectedAuthorizedAtMs !== null && actualCreatedAtMs !== expectedAuthorizedAtMs) {
          return failVerify("authorized_at_mismatch");
        }

        // Positive desktop human UI provenance check:
        // Verified empirically on Antigravity 2.36: direct desktop UI input carries both
        // userInput.userConfig and userInput.userAgentSpec, whereas SendUserCascadeMessage
        // external injection omits both.
        const hasUserConfig = isPlainObject(ui.userConfig) && Object.keys(ui.userConfig).length > 0;
        const hasUserAgentSpec = isPlainObject(ui.userAgentSpec) && Object.keys(ui.userAgentSpec).length > 0;
        if (!hasUserConfig || !hasUserAgentSpec) {
          return failVerify("missing_native_human_ui_provenance");
        }

        const rawText = extractRawUserInputText(ui);
        if (!rawText.trim()) {
          return failVerify("empty_user_input_text");
        }
        const trimmedStart = rawText.trimStart();
        if (
          DISALLOWED_APPROVAL_PREFIXES.some((prefix) => trimmedStart.startsWith(prefix))
          || DISALLOWED_APPROVAL_PROTOCOL_MARKERS.some((marker) => rawText.includes(marker))
        ) {
          return failVerify("disallowed_proxy_or_wake_envelope");
        }

        const textSha = sha256Hex(rawText);
        if (expectedSha && textSha !== expectedSha) {
          return failVerify("text_sha256_mismatch");
        }

        const bounded = truncateUtf8(rawText, MAX_VERIFIED_TEXT_UTF8_BYTES);
        return {
          ok: true,
          protocol_version: BRIDGE_PROTOCOL_VERSION,
          op: "verify_owner_input",
          host: "antigravity",
          verified: true,
          conversation_id: conversationId,
          trajectory_id: desc.trajectory_id,
          step_trajectory_id: stepTrajectoryId,
          step_index: actualIdx,
          execution_id: actualExecutionId,
          client_message_id: actualClientMsgId,
          created_at: actualCreatedAt,
          // Explicit ledger.py 5-key aliases for zero-ambiguity M3 consumption
          turn_id: actualExecutionId,
          message_item_id: actualClientMsgId,
          authorized_at: actualCreatedAt,
          role: "user",
          text_sha256: textSha,
          verified_text: bounded.text,
          verified_text_truncated: bounded.truncated,
          error_code: null,
        };
      });
    } finally {
      await Promise.resolve(transport.close()).catch(() => {});
    }
  }

  async function handleRequest(req) {
    if (!isPlainObject(req)) {
      throw bridgeInputError("INVALID_INPUT", "request body must be a JSON object");
    }
    switch (req.op) {
      case "health":
        return await handleHealth(req);
      case "deliver":
        return await handleDeliver(req);
      case "query":
        return await handleQuery(req);
      case "verify_owner_input":
        return await handleVerifyOwnerInput(req);
      default:
        throw bridgeInputError("UNSUPPORTED_OP", `unsupported op: ${String(req.op)}`);
    }
  }

  return { handleRequest };
}

async function readStdinJson() {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_STDIN_UTF8_BYTES) {
      throw bridgeInputError("INPUT_TOO_LARGE", `stdin exceeds ${MAX_STDIN_UTF8_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    throw bridgeInputError("INVALID_INPUT", "empty stdin JSON");
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw bridgeInputError("INVALID_JSON", "stdin is not valid JSON");
  }
}

export async function runBridgeCli() {
  const bridge = createAntigravityBridge();
  try {
    const req = await readStdinJson();
    const res = await bridge.handleRequest(req);
    process.stdout.write(`${JSON.stringify(res)}\n`);
  } catch (error) {
    // Exit 1 occurs exclusively during stdin parsing or pre-dispatch input validation.
    const errRes = {
      ok: false,
      protocol_version: BRIDGE_PROTOCOL_VERSION,
      request_sent: false,
      retryable: false,
      error_code: safeErrorCode(error, "BRIDGE_INTERNAL_ERROR"),
      reason: error?.bridgeCode ? error.message : "bridge execution failed",
    };
    process.stdout.write(`${JSON.stringify(errRes)}\n`);
    process.exitCode = 1;
  }
}

export function isDirectCliEntry(importMetaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const selfReal = fs.realpathSync(fileURLToPath(importMetaUrl));
    const argvReal = fs.realpathSync(argv1);
    if (process.platform === "win32") {
      return selfReal.toLowerCase() === argvReal.toLowerCase();
    }
    return selfReal === argvReal;
  } catch {
    try {
      return importMetaUrl === pathToFileURL(argv1).href;
    } catch {
      return false;
    }
  }
}

if (isDirectCliEntry()) {
  await runBridgeCli();
}
