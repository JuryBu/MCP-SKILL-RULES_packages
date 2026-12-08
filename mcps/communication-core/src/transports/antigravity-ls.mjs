import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { createLinkedAbortSignal, withLinkedAbortSignal } from "../abort-signal.mjs";
import { CoreError, requireInteger, requireText } from "../contracts.mjs";
import { readAntigravityRendererModel } from "../host-model-observation.mjs";
import { antigravityWorkspaceLabels } from "../antigravity-summary-index.mjs";

const execute = promisify(execFile);
const PACKAGE_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const DEFAULT_NATIVE_BIN_PATH = join(PACKAGE_ROOT, "bin", "comm-core.exe");
const discoveryFlights = new Map();
const hubKnownHttpPorts = new Map();
const HUB_KNOWN_PORTS_LIMIT = 32;
const SERVICE = "exa.language_server_pb.LanguageServerService";
const METHODS = new Set(["GetAllCascadeTrajectories", "GetCascadeTrajectorySteps", "GetCascadeTrajectoryGeneratorMetadata", "GetCascadeModelConfigData", "SendUserCascadeMessage"]);
const CONTENT_INDEX_BYTES = 2 * 1024 * 1024;
const CONTENT_TAIL_BYTES = 768 * 1024;
const CONTENT_TAIL_STEPS = 128;
const MODEL_FAST_TAIL_STEPS = 32;
const MODEL_DEEP_TAIL_STEPS = 128;
const MODEL_CACHE_LIMIT = 256;
const CONTENT_INDEX_ENTRIES = 4000;
const HUB_MAX_BYTES = 16 * 1024;
const HUB_FALLBACK_STAT_LIMIT = 64;
const HUB_FALLBACK_READ_LIMIT = 16;
const HUB_CLOCK_SKEW_MS = 15000;
const ISO_TS_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u;
const ERROR_STEP_TYPES = new Set(["error_message", "CORTEX_STEP_TYPE_ERROR_MESSAGE"]);
const USER_INPUT_STEP_TYPES = new Set(["user_input", "CORTEX_STEP_TYPE_USER_INPUT"]);
const PLANNER_RESPONSE_STEP_TYPES = new Set(["planner_response", "CORTEX_STEP_TYPE_PLANNER_RESPONSE"]);
const RUNNING_STATUS_SET = new Set(["RUNNING", "CASCADE_RUN_STATUS_RUNNING", "running"]);
const ERROR_STATUS_SET = new Set(["ERROR", "CORTEX_STEP_STATUS_ERROR"]);
const DEFAULT_POST_SEND_CHECK_DELAYS_MS = Object.freeze([50, 150]);
const DEFAULT_DISCOVERY_CACHE_TTL_MS = 300_000;
const CONTENT_INDEX_DISCOVERY_MAX_AGE_MS = 30_000;
const DEFAULT_MODEL_RECOVERY_COOLDOWN_MS = 30_000;
const MODEL_RECOVERY_TIMEOUT_MS = 6_000;
const MODEL_RECOVERY_LOOKBACK_STEPS = 256;
const MODEL_RECOVERY_MAX_CONFIG_BYTES = 64 * 1024;
const MODEL_RECOVERY_GENMETA_PROBE_BYTES = 2 * 1024 * 1024;
const MODEL_RECOVERY_GENMETA_MAX_PROBES = 18;
const MODEL_RECOVERY_CACHE_LIMIT = 256;
export const PLAN_MODEL_RECOVERY_SUFFIX = ":plan-model-recovery";
export const PLAN_MODEL_RECOVERY_TEXT = "[交流核心自动恢复提示] 因后台临时缺少会话模型配置，紧邻上一条刚送达的交流核心消息未能自动启动执行。现已按本对话原模型配置完成恢复唤醒，请直接处理上一条交流核心消息，无需单独回复本提示。";
const PLAN_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
const NON_PROGRESS_STEP_TYPES = new Set([
  "user_input",
  "CORTEX_STEP_TYPE_USER_INPUT",
  "error_message",
  "CORTEX_STEP_TYPE_ERROR_MESSAGE",
  "checkpoint",
  "CORTEX_STEP_TYPE_CHECKPOINT",
  "conversation_history",
  "CORTEX_STEP_TYPE_CONVERSATION_HISTORY",
  "ephemeral_message",
  "CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE",
  "system_message",
  "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
]);

export const ANTIGRAVITY_EXECUTION_FAILURE_CODES = Object.freeze([
  "plan_model_not_specified",
  "api_error",
  "policy_blocked",
  "executor_error",
]);
export const ANTIGRAVITY_TERMINATION_REASONS = Object.freeze([
  "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL",
  "EXECUTOR_TERMINATION_REASON_TERMINAL_CUSTOM_HOOK",
  "EXECUTOR_TERMINATION_REASON_USER_CANCELED",
  "EXECUTOR_TERMINATION_REASON_ERROR",
]);
const TERMINATION_REASON_SET = new Set(ANTIGRAVITY_TERMINATION_REASONS);

function normalizeTerminationReason(value) {
  return typeof value === "string" && TERMINATION_REASON_SET.has(value) ? value : undefined;
}

function validIsoTimestamp(value) {
  return typeof value === "string" && ISO_TS_RE.test(value) && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function stepOccurredAt(step) {
  return validIsoTimestamp(step?.metadata?.completedAt)
    ?? validIsoTimestamp(step?.metadata?.startedAt)
    ?? validIsoTimestamp(step?.metadata?.createdAt);
}

function isErrorStep(step) {
  return Boolean(step && typeof step === "object"
    && (ERROR_STEP_TYPES.has(step.type) || (step.errorMessage && typeof step.errorMessage === "object" && !Array.isArray(step.errorMessage))));
}

function isUserInputStep(step) {
  return Boolean(step && typeof step === "object"
    && (USER_INPUT_STEP_TYPES.has(step.type) || (step.userInput && typeof step.userInput === "object" && !Array.isArray(step.userInput))));
}

function isRealExecutionProgressStep(step) {
  if (!step || typeof step !== "object") return false;
  if (isErrorStep(step) || ERROR_STATUS_SET.has(step.status)) return false;
  if (isUserInputStep(step)) return false;
  if (typeof step.type === "string" && NON_PROGRESS_STEP_TYPES.has(step.type)) return false;
  if (PLANNER_RESPONSE_STEP_TYPES.has(step.type) || (step.plannerResponse && typeof step.plannerResponse === "object")) return true;
  const modelName = step.metadata?.modelUsage?.model;
  if (typeof modelName === "string" && modelName.trim() && modelName.trim().toLowerCase() !== "unknown") return true;
  return typeof step.type === "string" && step.type.length > 0;
}

function boundedPrimaryErrorText(step) {
  const errObj = step?.errorMessage?.error;
  if (!errObj || typeof errObj !== "object" || Array.isArray(errObj)) return "";
  const parts = [];
  for (const key of ["shortError", "modelErrorMessage", "userErrorMessage"]) {
    if (typeof errObj[key] === "string" && errObj[key]) {
      parts.push(errObj[key].slice(0, 1024));
    }
  }
  return parts.join(" ");
}

function boundedFallbackFullErrorText(step) {
  const full = step?.errorMessage?.error?.fullError;
  return typeof full === "string" && full ? full.slice(0, 1024) : "";
}

export function classifyAntigravityErrorStep(step) {
  if (!isErrorStep(step)) return null;
  const primary = boundedPrimaryErrorText(step);
  const scanText = primary || boundedFallbackFullErrorText(step);
  let code = "executor_error";
  if (/content\s+safety\s+filter|blocked\s+by\s+(?:content\s+)?safety|tos_violation|policy\s+violation|sensitive\s+words\s+that\s+violat/iu.test(scanText)) {
    code = "policy_blocked";
  } else if (/plan\s+model\s+not\s+specified|you\s+must\s+specify\s+a\s+valid\s+model/iu.test(scanText)) {
    code = "plan_model_not_specified";
  } else if (
    /\bapi\s+error\b|streamGenerateContent|\b(?:code\s+(?:400|401|403|404|429|500|502|503|504)|HTTP\s+(?:400|401|403|404|429|5\d\d))\b|\b(?:EOF|wsarecv|ECONNRESET|ECONNREFUSED|ETIMEDOUT|TLS|forcibly\s+closed|request\s+failed)\b/iu.test(scanText)
    || /\b(?:FAILED_PRECONDITION|RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL|NOT_FOUND)\b/u.test(scanText)
  ) {
    code = "api_error";
  }
  const occurredAt = stepOccurredAt(step);
  return {
    code,
    ...(occurredAt ? { occurred_at: occurredAt } : {}),
  };
}

export function evaluateAntigravityExecutionFailure({ steps = [], status, terminationReason } = {}) {
  const safeTerminationReason = normalizeTerminationReason(terminationReason);
  const running = typeof status === "string" && RUNNING_STATUS_SET.has(status);
  let lastErrorIndex = -1;
  let lastError = null;
  for (let i = 0; i < steps.length; i += 1) {
    const classified = classifyAntigravityErrorStep(steps[i]);
    if (classified) {
      lastErrorIndex = i;
      lastError = classified;
    }
  }
  if (lastError) {
    let progressedAfterError = false;
    for (let i = lastErrorIndex + 1; i < steps.length; i += 1) {
      if (isRealExecutionProgressStep(steps[i])) {
        progressedAfterError = true;
        break;
      }
    }
    if (!progressedAfterError) {
      return {
        code: lastError.code,
        ...(lastError.occurred_at ? { occurred_at: lastError.occurred_at } : {}),
        current: !running,
        ...(safeTerminationReason ? { termination_reason: safeTerminationReason } : {}),
      };
    }
    if (safeTerminationReason === "EXECUTOR_TERMINATION_REASON_ERROR") {
      const tailStep = steps.at(-1);
      const tailLooksCompleted = Boolean(tailStep
        && PLANNER_RESPONSE_STEP_TYPES.has(tailStep.type)
        && !ERROR_STATUS_SET.has(tailStep.status));
      if (!tailLooksCompleted) {
        const occurredAt = tailStep && ERROR_STATUS_SET.has(tailStep.status) ? stepOccurredAt(tailStep) : undefined;
        return {
          code: "executor_error",
          ...(occurredAt ? { occurred_at: occurredAt } : {}),
          current: !running,
          termination_reason: safeTerminationReason,
        };
      }
    }
    return {
      code: lastError.code,
      ...(lastError.occurred_at ? { occurred_at: lastError.occurred_at } : {}),
      current: false,
      ...(safeTerminationReason ? { termination_reason: safeTerminationReason } : {}),
    };
  }
  if (safeTerminationReason === "EXECUTOR_TERMINATION_REASON_ERROR") {
    const tailStep = steps.at(-1);
    const tailLooksCompleted = Boolean(tailStep
      && PLANNER_RESPONSE_STEP_TYPES.has(tailStep.type)
      && !ERROR_STATUS_SET.has(tailStep.status));
    const occurredAt = tailStep && ERROR_STATUS_SET.has(tailStep.status) ? stepOccurredAt(tailStep) : undefined;
    return {
      code: "executor_error",
      ...(occurredAt ? { occurred_at: occurredAt } : {}),
      current: !running && !tailLooksCompleted,
      termination_reason: safeTerminationReason,
    };
  }
  return null;
}

function isValidPlanModelIdentifier(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || !PLAN_MODEL_ID_RE.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (lower === "unknown" || lower.includes("unspecified")) return false;
  return true;
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function serializeBoundedCascadeConfig(candidate) {
  let serialized;
  try {
    serialized = JSON.stringify(candidate);
  } catch {
    return null;
  }
  if (!serialized || Buffer.byteLength(serialized, "utf8") > MODEL_RECOVERY_MAX_CONFIG_BYTES) return null;
  try {
    return JSON.parse(serialized);
  } catch {
    return null;
  }
}

function extractValidCascadeConfig(step) {
  const userInput = step?.userInput;
  if (!isPlainObject(userInput)) return null;
  for (const key of ["userConfig", "lastUserConfig"]) {
    const candidate = userInput[key];
    if (!isPlainObject(candidate)) continue;
    const planModel = candidate.plannerConfig?.planModel;
    if (!isValidPlanModelIdentifier(planModel)) continue;
    const requestedModel = candidate.plannerConfig?.requestedModel;
    if (requestedModel !== undefined && requestedModel !== null) {
      if (!isPlainObject(requestedModel)) continue;
      if (requestedModel.model !== undefined && !isValidPlanModelIdentifier(requestedModel.model)) continue;
    }
    const serialized = serializeBoundedCascadeConfig(candidate);
    if (serialized) return serialized;
  }
  return null;
}

export function extractCascadeConfigFromGeneratorMetadata(entry) {
  if (!isPlainObject(entry) || !isPlainObject(entry.plannerConfig)) return null;
  const rawPlanner = entry.plannerConfig;
  const planModel = rawPlanner.planModel;
  if (!isValidPlanModelIdentifier(planModel)) return null;
  const requestedModel = rawPlanner.requestedModel;
  if (requestedModel !== undefined && requestedModel !== null) {
    if (!isPlainObject(requestedModel)) return null;
    if (requestedModel.model !== undefined && !isValidPlanModelIdentifier(requestedModel.model)) return null;
  }
  const chatModelName = entry.chatModel?.model;
  if (typeof chatModelName === "string" && chatModelName.trim()) {
    const trimmedChatModel = chatModelName.trim();
    if (trimmedChatModel.toLowerCase() !== "unknown" && isValidPlanModelIdentifier(trimmedChatModel) && trimmedChatModel !== planModel) {
      return null;
    }
  }
  const plannerConfig = { planModel };
  if (requestedModel !== undefined && requestedModel !== null) {
    plannerConfig.requestedModel = requestedModel;
  }
  if (isPlainObject(rawPlanner.declarativeMixinConfig)) {
    plannerConfig.declarativeMixinConfig = rawPlanner.declarativeMixinConfig;
  }
  if (isPlainObject(rawPlanner.customizationDiscoveryConfig)) {
    const discovery = {};
    const rawSkills = rawPlanner.customizationDiscoveryConfig.skills;
    if (isPlainObject(rawSkills) && Array.isArray(rawSkills.builtinSkillNames)) {
      const names = rawSkills.builtinSkillNames.filter(name => typeof name === "string" && name.length > 0);
      if (names.length) discovery.skills = { builtinSkillNames: names };
    }
    const rawAgents = rawPlanner.customizationDiscoveryConfig.agents;
    if (isPlainObject(rawAgents) && Array.isArray(rawAgents.builtinAgentNames)) {
      const names = rawAgents.builtinAgentNames.filter(name => typeof name === "string" && name.length > 0);
      if (names.length) discovery.agents = { builtinAgentNames: names };
    }
    if (Object.keys(discovery).length) plannerConfig.customizationDiscoveryConfig = discovery;
  }
  const autoExecutionPolicy = rawPlanner.toolConfig?.runCommand?.autoCommandConfig?.autoExecutionPolicy;
  if (typeof autoExecutionPolicy === "string" && autoExecutionPolicy.trim()) {
    plannerConfig.toolConfig = {
      runCommand: {
        autoCommandConfig: {
          autoExecutionPolicy: autoExecutionPolicy.trim(),
        },
      },
    };
  }
  if (typeof rawPlanner.useAiCredits === "boolean") plannerConfig.useAiCredits = rawPlanner.useAiCredits;
  if (typeof rawPlanner.supportsLatexRendering === "boolean") plannerConfig.supportsLatexRendering = rawPlanner.supportsLatexRendering;
  const candidate = {
    plannerConfig,
    ...(plannerConfig.declarativeMixinConfig
      ? {
          executorConfig: { useCoreDirect: true },
          conversationHistoryConfig: {},
        }
      : {}),
  };
  return serializeBoundedCascadeConfig(candidate);
}

function unrefSleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    let onAbort;
    const timer = setTimeout(() => {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    if (signal) {
      onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function workspaceLabels(summary, metadata) {
  const uris = [
    ...[summary.workspaces, metadata.workspaces].flatMap(rows => Array.isArray(rows) ? rows.slice(0, 4).map(row => row?.workspaceFolderAbsoluteUri) : []),
    ...(Array.isArray(metadata.workspaceUris) ? metadata.workspaceUris.slice(0, 4) : []),
  ];
  return antigravityWorkspaceLabels(uris);
}

function failure(code = "ls_unavailable") {
  return new CoreError(code, "反重力对话接口未取得可核对结果");
}

function discoveryPath(executablePath) {
  const requested = executablePath ?? join(process.env.LOCALAPPDATA ?? "", "Programs", "antigravity", "resources", "bin", "language_server.exe");
  if (typeof requested !== "string" || !/^[A-Za-z]:[\\/]/.test(requested) || /[\u0000-\u001f\u007f]/.test(requested)) throw failure("ls_path_missing");
  const expected = win32.normalize(requested);
  const executableName = win32.basename(expected);
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.exe$/i.test(executableName)) throw failure("ls_path_missing");
  return expected;
}

function resolveDaemonDir(daemonDir, expectedExecutable) {
  if (daemonDir === undefined) {
    const lower = expectedExecutable.toLowerCase();
    if (win32.basename(lower) !== "language_server.exe" || !lower.includes("antigravity")) return null;
    const defaultRoot = process.env.USERPROFILE ? join(process.env.USERPROFILE, ".gemini", "antigravity", "daemon") : null;
    if (!defaultRoot || !/^[A-Za-z]:[\\/]/.test(defaultRoot) || /[\u0000-\u001f\u007f]/.test(defaultRoot)) return null;
    return win32.normalize(defaultRoot);
  }
  if (daemonDir === null) return null;
  if (typeof daemonDir !== "string" || !/^[A-Za-z]:[\\/]/.test(daemonDir) || /[\u0000-\u001f\u007f]/.test(daemonDir)) {
    throw failure("ls_path_missing");
  }
  return win32.normalize(daemonDir);
}

function validCsrfText(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > 4096 || /[^\u0021-\u007e]/.test(trimmed)) return null;
  return trimmed;
}

async function parseHubContent(filePath, mtimeMs, pid, portSet, signal) {
  if (signal?.aborted) throw failure("ls_cancelled");
  let raw;
  try {
    raw = await readFile(filePath, { encoding: "utf8", signal });
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw failure("ls_cancelled");
    return null;
  }
  if (Buffer.byteLength(raw, "utf8") > HUB_MAX_BYTES) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.pid !== pid || !Number.isInteger(parsed.httpPort) || !portSet.has(parsed.httpPort)) return null;
  const csrf = validCsrfText(parsed.csrfToken);
  if (!csrf) return null;
  const httpsPort = Number.isInteger(parsed.httpsPort) && parsed.httpsPort > 0 && parsed.httpsPort <= 65535
    && parsed.httpsPort !== parsed.httpPort
    ? parsed.httpsPort
    : null;
  return { csrf, httpPort: parsed.httpPort, httpsPort, mtimeMs };
}

function rememberHubKnownPorts(pid, httpPort, httpsPort) {
  if (hubKnownHttpPorts.has(pid)) hubKnownHttpPorts.delete(pid);
  else if (hubKnownHttpPorts.size >= HUB_KNOWN_PORTS_LIMIT) {
    const oldest = hubKnownHttpPorts.keys().next().value;
    if (oldest !== undefined) hubKnownHttpPorts.delete(oldest);
  }
  hubKnownHttpPorts.set(pid, { httpPort, httpsPort });
}

function getKnownHubPorts(candidate) {
  const known = hubKnownHttpPorts.get(candidate?.pid);
  if (!known || !Array.isArray(candidate?.ports) || !candidate.ports.includes(known.httpPort)) return null;
  return known;
}

async function readHubRecord(filePath, pid, portSet, minMtimeMs, signal) {
  if (signal?.aborted) throw failure("ls_cancelled");
  let stat;
  try {
    stat = await lstat(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > HUB_MAX_BYTES) return null;
  const mtimeMs = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0;
  if (minMtimeMs !== null && mtimeMs < minMtimeMs) return null;
  return parseHubContent(filePath, mtimeMs, pid, portSet, signal);
}

async function resolveHubDaemonCandidate(pid, allPorts, createdMs, daemonDir, signal) {
  if (signal?.aborted) throw failure("ls_cancelled");
  if (!daemonDir || !allPorts.length) return null;
  try {
    const dirStat = await lstat(daemonDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const portSet = new Set(allPorts);
  const minMtimeMs = Number.isSafeInteger(createdMs) && createdMs > 0 ? createdMs - HUB_CLOCK_SKEW_MS : null;
  const directMatches = [];
  for (const port of allPorts) {
    if (signal?.aborted) throw failure("ls_cancelled");
    const record = await readHubRecord(win32.join(daemonDir, `hub_${port}.json`), pid, portSet, minMtimeMs, signal);
    if (record && record.httpPort === port) directMatches.push(record);
  }
  let matches = directMatches;
  if (!matches.length) {
    if (signal?.aborted) throw failure("ls_cancelled");
    let entries;
    try {
      entries = await readdir(daemonDir, { withFileTypes: true });
    } catch {
      return null;
    }
    if (signal?.aborted) throw failure("ls_cancelled");
    const candidates = [];
    let stated = 0;
    for (const entry of entries) {
      if (signal?.aborted) throw failure("ls_cancelled");
      if (!entry.isFile() || entry.isSymbolicLink() || !/^hub_[A-Za-z0-9_.-]{1,64}\.json$/i.test(entry.name)) continue;
      if (stated >= HUB_FALLBACK_STAT_LIMIT) break;
      stated += 1;
      const fullPath = win32.join(daemonDir, entry.name);
      try {
        const st = await lstat(fullPath);
        if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > HUB_MAX_BYTES) continue;
        const mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0;
        if (minMtimeMs !== null && mtimeMs < minMtimeMs) continue;
        candidates.push({ fullPath, mtimeMs });
      } catch {}
    }
    candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
    const fallbackMatches = [];
    for (const item of candidates.slice(0, HUB_FALLBACK_READ_LIMIT)) {
      if (signal?.aborted) throw failure("ls_cancelled");
      const record = await parseHubContent(item.fullPath, item.mtimeMs, pid, portSet, signal);
      if (record) fallbackMatches.push(record);
    }
    matches = fallbackMatches;
  }
  if (!matches.length) return null;
  matches.sort((left, right) => right.mtimeMs - left.mtimeMs);
  const best = matches[0];
  if (matches.some(item => item.mtimeMs === best.mtimeMs && (item.csrf !== best.csrf || item.httpPort !== best.httpPort))) {
    return null;
  }
  rememberHubKnownPorts(pid, best.httpPort, best.httpsPort);
  return { csrf: best.csrf, ports: [best.httpPort, ...allPorts.filter(port => port !== best.httpPort)].slice(0, 8) };
}

function waitForDiscovery(promise, signal) {
  const pending = Promise.resolve(promise);
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(failure("ls_cancelled"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function discoverAntigravityProcesses({ signal, executablePath, daemonDir } = {}) {
  const expected = discoveryPath(executablePath);
  const resolvedDaemonDir = resolveDaemonDir(daemonDir, expected);
  if (signal?.aborted) throw failure("ls_cancelled");
  const key = `${expected.toLowerCase()}\0${resolvedDaemonDir ? resolvedDaemonDir.toLowerCase() : ""}`;
  let flight = discoveryFlights.get(key);
  if (flight?.controller.signal.aborted) {
    await waitForDiscovery(flight.promise.catch(() => {}), signal);
    return discoverAntigravityProcesses({ signal, executablePath: expected, daemonDir: resolvedDaemonDir });
  }
  if (!flight) {
    flight = { controller: new AbortController(), waiters: 0, settled: false };
    const current = flight;
    flight.promise = queryAntigravityProcesses(expected, resolvedDaemonDir, flight.controller.signal).finally(() => {
      current.settled = true;
      if (discoveryFlights.get(key) === current) discoveryFlights.delete(key);
    });
    discoveryFlights.set(key, flight);
  }
  flight.waiters += 1;
  try {
    return structuredClone(await waitForDiscovery(flight.promise, signal));
  } finally {
    flight.waiters -= 1;
    if (!flight.waiters && !flight.settled) flight.controller.abort();
  }
}

function resolveNativeDiscoveryBin() {
  const configured = process.env.COMMUNICATION_CORE_NATIVE_BIN;
  let candidate;
  if (configured !== undefined) {
    const trimmed = configured.trim();
    if (!trimmed || /^(?:0|false|off|no)$/iu.test(trimmed)) return null;
    if (!/^[A-Za-z]:[\\/]/u.test(trimmed) || /[\u0000-\u001f\u007f]/u.test(trimmed) || !/\.exe$/iu.test(trimmed)) {
      return null;
    }
    candidate = win32.normalize(trimmed);
  } else {
    candidate = DEFAULT_NATIVE_BIN_PATH;
  }
  try {
    const st = lstatSync(candidate);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    if (win32.normalize(realpathSync(candidate)).toLowerCase() !== candidate.toLowerCase()) return null;
    return candidate;
  } catch {
    return null;
  }
}

async function queryAntigravityProcesses(expected, daemonDir, signal) {
  const executableName = win32.basename(expected);
  const escaped = expected.replaceAll("'", "''");
  const escapedName = executableName.replaceAll("'", "''");
  const hostExecutable = win32.join(win32.dirname(win32.dirname(win32.dirname(expected))), "Antigravity.exe").replaceAll("'", "''");
  const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $items=@(); $processes=@(Get-CimInstance Win32_Process -Filter "Name='${escapedName}'"); $listening=@(); if($processes.Count){$listening=@(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue)}; foreach($process in $processes){if($process.ExecutablePath -ne '${escaped}'){continue}; $match=[regex]::Match([string]$process.CommandLine,'--csrf_token(?:=|\\s+)([^\\s]+)'); $rawCsrf=if($match.Success){$match.Groups[1].Value.Trim('"')}else{''}; $csrf=if($rawCsrf.Length -gt 0){$rawCsrf}else{$null}; $createdMs=$null; try{if($process.CreationDate){$createdMs=[int64][Math]::Floor(($process.CreationDate.ToUniversalTime()-[datetime]::new(1970,1,1,0,0,0,[DateTimeKind]::Utc)).TotalMilliseconds)}}catch{$createdMs=$null}; $ports=@($listening | Where-Object OwningProcess -eq $process.ProcessId | Select-Object -ExpandProperty LocalPort -Unique); $hostId=$null; $hostPorts=@(); try{$hostProcess=Get-Process -Id $process.ParentProcessId -ErrorAction SilentlyContinue; if($hostProcess -and $hostProcess.Path -eq '${hostExecutable}'){$hostId=$hostProcess.Id; $hostPorts=@($listening | Where-Object OwningProcess -eq $hostId | Select-Object -ExpandProperty LocalPort -Unique)}}catch{$hostId=$null; $hostPorts=@()}; $items+=[PSCustomObject]@{pid=$process.ProcessId;csrf=$csrf;created_ms=$createdMs;ports=$ports;host_pid=$hostId;host_ports=$hostPorts}}; ConvertTo-Json -InputObject @($items) -Compress -Depth 4`;
  let closed;
  try {
    let decoded;
    const nativeBin = resolveNativeDiscoveryBin();
    if (signal?.aborted) throw failure("ls_cancelled");
    if (nativeBin) {
      let nativeClosed;
      try {
        const nativePending = execute(nativeBin, ["discover-ag", "--executable-path", expected], { signal, windowsHide: true, timeout: 4000, maxBuffer: 128 * 1024, encoding: "utf8" });
        if (nativePending.child) {
          nativeClosed = new Promise(resolve => {
            nativePending.child.once("close", resolve);
            nativePending.child.once("error", resolve);
          });
        }
        const { stdout: nativeStdout } = await nativePending;
        const parsedNative = JSON.parse(nativeStdout.replace(/^\uFEFF/, "").trim());
        if (Array.isArray(parsedNative) && parsedNative.length <= 16) {
          decoded = parsedNative;
        }
      } catch (nativeErr) {
        if (signal?.aborted || nativeErr?.name === "AbortError") throw failure("ls_cancelled");
        decoded = undefined;
      } finally {
        await nativeClosed;
      }
    }
    if (signal?.aborted) throw failure("ls_cancelled");
    if (decoded === undefined) {
      const pending = execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { signal, windowsHide: true, timeout: 8000, maxBuffer: 128 * 1024, encoding: "utf8" });
      if (pending.child) closed = new Promise(resolve => pending.child.once("close", resolve));
      const { stdout } = await pending;
      decoded = JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
    }
    if (!Array.isArray(decoded) || decoded.length > 16) throw failure();
    const results = [];
    for (const candidate of decoded) {
      if (signal?.aborted) throw failure("ls_cancelled");
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw failure();
      const pid = requireInteger(candidate.pid, "pid", 1, 2147483647);
      if (!Array.isArray(candidate.ports)) throw failure();
      const allPorts = [...new Set(candidate.ports)].slice(0, 16).map(port => requireInteger(port, "port", 1, 65535));
      let ports = allPorts.slice(0, 8);
      let csrf;
      if (candidate.csrf === null && Object.hasOwn(candidate, "csrf")) {
        const resolved = await resolveHubDaemonCandidate(pid, allPorts, candidate.created_ms, daemonDir, signal);
        if (!resolved) continue;
        csrf = requireText(resolved.csrf, "csrf", 4096);
        ports = resolved.ports;
      } else {
        hubKnownHttpPorts.delete(pid);
        const checked = validCsrfText(requireText(candidate.csrf, "csrf", 4096));
        if (!checked) throw failure();
        csrf = checked;
      }
      results.push({
        pid,
        csrf,
        ports,
        ...(Number.isSafeInteger(candidate.host_pid) && candidate.host_pid > 0 && Array.isArray(candidate.host_ports) ? {
          host_pid: candidate.host_pid,
          host_ports: [...new Set(candidate.host_ports)].filter(port => Number.isInteger(port) && port > 0 && port <= 65535).sort((left, right) => left - right).slice(0, 4),
        } : {}),
      });
    }
    if (results.length > 8) throw failure();
    return results;
  } catch (error) {
    if ((error instanceof CoreError && error.code === "ls_cancelled") || signal?.aborted || error?.name === "AbortError") {
      throw failure("ls_cancelled");
    }
    throw failure("ls_discovery_failed");
  } finally {
    await closed;
  }
}

function contentDescription(id, value) {
  const metadata = value?.trajectoryMetadata;
  if (metadata?.rootConversationId !== id || !id.trim() || Buffer.byteLength(id, "utf8") > 256
    || typeof value.trajectoryId !== "string" || !value.trajectoryId
    || !Number.isSafeInteger(value.stepCount ?? 0) || (value.stepCount ?? 0) < 0) return null;
  return {
    cascade_id: id, trajectory_id: value.trajectoryId, status: value.status, step_count: value.stepCount ?? 0,
    title: value.summary, workspace: workspaceLabels(value, metadata),
    updated_at: value.lastModifiedTime ?? value.updatedAt ?? value.lastModified,
  };
}

export function compactAntigravitySteps(body, stepOffset = 0) {
  if (body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 0) return { steps: [] };
  if (!Array.isArray(body?.steps) || body.steps.length > 2000) throw failure("ls_invalid_steps");
  return {
    steps: body.steps.map((step, offset) => {
      const source = step.metadata?.sourceTrajectoryStepInfo;
      const index = Number.isSafeInteger(source?.stepIndex) ? source.stepIndex : stepOffset + offset;
      const input = step.userInput;
      const response = step.plannerResponse;
      const toolCalls = response?.toolCalls;
      const executionError = classifyAntigravityErrorStep(step);
      return {
        index,
        type: typeof step.type === "string" ? step.type : "",
        status: typeof step.status === "string" ? step.status : "",
        cascade_id: typeof source?.cascadeId === "string" ? source.cascadeId : null,
        trajectory_id: typeof source?.trajectoryId === "string" ? source.trajectoryId : null,
        timestamp: step.metadata?.createdAt ?? null,
        started_at: step.metadata?.startedAt ?? null,
        completed_at: step.metadata?.completedAt ?? null,
        execution_id: typeof step.metadata?.executionId === "string" ? step.metadata.executionId : null,
        ...(step.metadata?.isInterruptingStep === true ? { interrupting: true } : {}),
        model: typeof step.metadata?.modelUsage?.model === "string" ? step.metadata.modelUsage.model : null,
        ...(executionError ? { execution_error: executionError } : {}),
        ...(input ? { user_input: {
          text: Array.isArray(input.items) ? input.items.map(item => typeof item.text === "string" ? item.text : "").join("\n") : "",
          client_message_id: typeof input.clientMessageId === "string" ? input.clientMessageId : null,
        } } : {}),
        ...(response ? { assistant_response: {
          text: typeof response.response === "string" ? response.response : typeof response.modifiedResponse === "string" ? response.modifiedResponse : "",
          message_id: typeof response.messageId === "string" ? response.messageId : null,
          final: response.stopReason === "STOP_REASON_STOP_PATTERN" && (toolCalls == null || (Array.isArray(toolCalls) && toolCalls.length === 0)),
          ...(Array.isArray(toolCalls) && toolCalls.length ? { has_tool_calls: true } : {}),
        } } : {}),
      };
    }),
  };
}

export class AntigravityLsTransport {
  constructor({
    discover = discoverAntigravityProcesses,
    fetchImpl = fetch,
    WebSocketImpl = WebSocket,
    timeoutMs = 8000,
    maxResponseBytes = 8 * 1024 * 1024,
    discoveryCacheTtlMs = DEFAULT_DISCOVERY_CACHE_TTL_MS,
    postSendCheckDelaysMs = DEFAULT_POST_SEND_CHECK_DELAYS_MS,
    modelRecoveryCooldownMs = DEFAULT_MODEL_RECOVERY_COOLDOWN_MS,
    now = () => Date.now(),
  } = {}) {
    this.discover = discover;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.timeoutMs = requireInteger(timeoutMs, "timeoutMs", 50, 30000);
    this.maxResponseBytes = requireInteger(maxResponseBytes, "maxResponseBytes", 1024, 16 * 1024 * 1024);
    this.discoveryCacheTtlMs = Number.isSafeInteger(discoveryCacheTtlMs) && discoveryCacheTtlMs >= 0 && discoveryCacheTtlMs <= 600_000
      ? discoveryCacheTtlMs
      : DEFAULT_DISCOVERY_CACHE_TTL_MS;
    this.postSendCheckDelaysMs = Array.isArray(postSendCheckDelaysMs)
      ? postSendCheckDelaysMs.filter(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 5000).slice(0, 4)
      : [...DEFAULT_POST_SEND_CHECK_DELAYS_MS];
    this.modelRecoveryCooldownMs = Number.isSafeInteger(modelRecoveryCooldownMs) && modelRecoveryCooldownMs >= 0 && modelRecoveryCooldownMs <= 3_600_000
      ? modelRecoveryCooldownMs
      : DEFAULT_MODEL_RECOVERY_COOLDOWN_MS;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.discoveryCache = null;
    this.discoveryCacheGeneration = 0;
    this.endpoints = new Map();
    this.lastKnownInvocations = new Map();
    this.lastKnownCascadeConfigs = new Map();
    this.recoveryCooldowns = new Map();
    this.recoveryInFlight = new Map();
    this.activeRecoveries = new Set();
    this.closeController = new AbortController();
    this.closed = false;
    this.submissionTracking = true;
  }

  async request(endpoint, method, payload, signal, { maxResponseBytes = this.maxResponseBytes, discardBody = false } = {}) {
    if (this.closed || !METHODS.has(method) || (discardBody && method !== "GetCascadeTrajectoryGeneratorMetadata")) throw failure("ls_method_rejected");
    const linked = createLinkedAbortSignal({
      signals: [this.closeController.signal, signal],
      timeoutMs: this.timeoutMs,
    });
    const combined = linked.signal;
    try {
      if (combined.aborted) throw failure("ls_cancelled");
      const response = await this.fetchImpl(`http://127.0.0.1:${endpoint.port}/${SERVICE}/${method}`, {
        method: "POST", redirect: "error", signal: combined,
        headers: { "content-type": "application/json", "x-codeium-csrf-token": endpoint.csrf },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw failure("ls_http_error");
      if (discardBody) {
        await response.body?.cancel();
        if (combined.aborted) throw failure("ls_cancelled");
        return {};
      }
      const reader = response.body?.getReader();
      if (!reader) return {};
      const chunks = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > Math.min(this.maxResponseBytes, maxResponseBytes)) throw failure("ls_response_too_large");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? JSON.parse(text) : {};
      if (!body || typeof body !== "object" || Array.isArray(body)) throw failure("ls_invalid_json");
      return body;
    } catch (error) {
      if (error instanceof CoreError) throw error;
      throw failure();
    } finally {
      linked.cleanup();
    }
  }

  #invalidateDiscoveryCache(generation) {
    if (generation === undefined || this.discoveryCache?.generation === generation) {
      this.discoveryCache = null;
    }
  }

  async #discoverCandidates({ signal, forceRefresh = false, maxAgeMs } = {}) {
    if (this.closed || signal?.aborted) throw failure("ls_cancelled");
    const ttl = maxAgeMs === undefined ? this.discoveryCacheTtlMs : Math.min(this.discoveryCacheTtlMs, maxAgeMs);
    if (!forceRefresh && ttl > 0 && this.discoveryCache) {
      const age = this.now() - this.discoveryCache.at;
      if (age >= 0 && age < ttl) {
        return {
          candidates: structuredClone(this.discoveryCache.candidates),
          fromCache: true,
          generation: this.discoveryCache.generation,
        };
      }
      this.discoveryCache = null;
    }
    const candidates = await waitForDiscovery(this.discover({ signal }), signal);
    if (this.closed || signal?.aborted) throw failure("ls_cancelled");
    if (Array.isArray(candidates) && candidates.length > 0 && this.discoveryCacheTtlMs > 0) {
      this.discoveryCacheGeneration += 1;
      const generation = this.discoveryCacheGeneration;
      this.discoveryCache = { at: this.now(), generation, candidates: structuredClone(candidates) };
      return { candidates, fromCache: false, generation };
    }
    this.discoveryCache = null;
    return { candidates, fromCache: false, generation: this.discoveryCacheGeneration };
  }

  async resolve(target, { signal } = {}) {
    const cascadeId = requireText(target?.conversation_id, "conversation_id", 256);
    return withLinkedAbortSignal({
      signals: [this.closeController.signal, signal],
      timeoutMs: this.timeoutMs,
    }, async ({ signal: operationSignal }) => {
      if (operationSignal.aborted) throw failure("ls_cancelled");
      const probeCandidates = async candidates => {
        const matches = [];
        for (const candidate of candidates) {
          const knownHub = getKnownHubPorts(candidate);
          const candidatePorts = knownHub
            ? [knownHub.httpPort, ...candidate.ports.filter(port => port !== knownHub.httpPort && port !== knownHub.httpsPort)]
            : candidate.ports;
          let hubPrimaryResponded = false;
          for (const port of candidatePorts) {
            if (knownHub && hubPrimaryResponded) break;
            const endpoint = { pid: candidate.pid, csrf: candidate.csrf, port, ls_ports: candidate.ports,
              ...(candidate.host_pid ? { host_pid: candidate.host_pid, host_ports: candidate.host_ports } : {}),
            };
            try {
              const body = await this.request(endpoint, "GetAllCascadeTrajectories", {}, operationSignal);
              if (knownHub && port === knownHub.httpPort) hubPrimaryResponded = true;
              const summary = body.trajectorySummaries?.[cascadeId];
              let description;
              if (summary) {
                if (summary.trajectoryMetadata?.rootConversationId !== cascadeId) continue;
                const updatedAt = summary.lastModifiedTime ?? summary.updatedAt ?? summary.lastModified;
                const terminationReason = normalizeTerminationReason(summary.latestExecutorTerminationReason);
                const lastUserStep = Number.isSafeInteger(summary.lastUserInputStepIndex) && summary.lastUserInputStepIndex >= 0
                  ? summary.lastUserInputStepIndex
                  : undefined;
                description = {
                  cascade_id: cascadeId,
                  trajectory_id: requireText(summary.trajectoryId, "trajectory_id", 256),
                  status: requireText(summary.status, "status", 128),
                  step_count: requireInteger(summary.stepCount ?? 0, "step_count", 0),
                  title: typeof summary.summary === "string" ? summary.summary : "",
                  ...(typeof updatedAt === "string" && Number.isFinite(Date.parse(updatedAt)) ? { updated_at: updatedAt } : {}),
                  ...(terminationReason ? { latest_executor_termination_reason: terminationReason } : {}),
                  ...(lastUserStep !== undefined ? { last_user_input_step_index: lastUserStep } : {}),
                };
              } else {
                const stored = await this.request(endpoint, "GetCascadeTrajectorySteps", { cascadeId, stepOffset: 0 }, operationSignal);
                const { steps } = compactAntigravitySteps(stored);
                if (!steps.length || steps.length >= 2000 || steps.some((step, index) => step.index !== index || step.cascade_id !== cascadeId)) continue;
                const trajectories = new Set(steps.map(step => step.trajectory_id));
                if (trajectories.size !== 1) continue;
                const trajectoryId = requireText(steps[0].trajectory_id, "trajectory_id", 256);
                let persistedLastUserStep;
                const rawSteps = Array.isArray(stored?.steps) ? stored.steps : [];
                const cacheKey = `${cascadeId}\0${trajectoryId}`;
                for (let idx = 0; idx < rawSteps.length; idx += 1) {
                  const rawStep = rawSteps[idx];
                  if (!isUserInputStep(rawStep)) continue;
                  const stepIdx = Number.isSafeInteger(steps[idx]?.index) ? steps[idx].index : idx;
                  persistedLastUserStep = stepIdx;
                  const observedConfig = extractValidCascadeConfig(rawStep);
                  if (observedConfig) {
                    this.#rememberCascadeConfig(cacheKey, stepIdx, observedConfig);
                  }
                }
                description = {
                  cascade_id: cascadeId,
                  trajectory_id: trajectoryId,
                  status: "CASCADE_RUN_STATUS_NOT_LOADED",
                  step_count: steps.length,
                  title: "",
                  identity_source: "persisted_trajectory_steps",
                  ...(persistedLastUserStep !== undefined ? { last_user_input_step_index: persistedLastUserStep } : {}),
                };
              }
              matches.push({ endpoint, description });
            } catch {
            }
            if (operationSignal.aborted) throw failure("ls_cancelled");
          }
        }
        return matches;
      };
      const first = await this.#discoverCandidates({ signal: operationSignal });
      if (operationSignal.aborted) throw failure("ls_cancelled");
      let matches = await probeCandidates(first.candidates);
      if (first.fromCache && matches.length === 0 && !operationSignal.aborted) {
        this.#invalidateDiscoveryCache(first.generation);
        const refreshed = await this.#discoverCandidates({ signal: operationSignal, forceRefresh: true });
        if (operationSignal.aborted) throw failure("ls_cancelled");
        matches = await probeCandidates(refreshed.candidates);
      }
      if (matches.length !== 1) throw failure(matches.length ? "ls_target_ambiguous" : "ls_target_unavailable");
      this.endpoints.set(cascadeId, {
        ...matches[0].endpoint,
        trajectory_id: matches[0].description.trajectory_id,
        status: matches[0].description.status,
        step_count: matches[0].description.step_count,
        ...(matches[0].description.latest_executor_termination_reason
          ? { latest_executor_termination_reason: matches[0].description.latest_executor_termination_reason }
          : {}),
        ...(matches[0].description.last_user_input_step_index !== undefined
          ? { last_user_input_step_index: matches[0].description.last_user_input_step_index }
          : {}),
        observed_at: Date.now(),
      });
      return matches[0];
    });
  }

  async describe(target, options = {}) {
    return (await this.resolve(target, options)).description;
  }

  async #contentIndex(signal) {
    if (this.closed || signal.aborted) throw failure("ls_cancelled");
    const scanCandidates = async candidates => {
      const entries = new Map();
      const ambiguous = new Set();
      const respondingEndpoints = [];
      let partial = false;
      let anyUnreachable = false;
      for (const candidate of candidates) {
        let accepted = false;
        const knownHub = getKnownHubPorts(candidate);
        const candidatePorts = knownHub
          ? [knownHub.httpPort, ...candidate.ports.filter(port => port !== knownHub.httpPort && port !== knownHub.httpsPort)]
          : candidate.ports;
        for (const port of candidatePorts) {
          if (signal.aborted) throw failure("ls_cancelled");
          const endpoint = { pid: candidate.pid, csrf: candidate.csrf, port, ls_ports: candidate.ports,
            ...(candidate.host_pid ? { host_pid: candidate.host_pid, host_ports: candidate.host_ports } : {}) };
          let body;
          try {
            body = await this.request(endpoint, "GetAllCascadeTrajectories", {}, signal, { maxResponseBytes: CONTENT_INDEX_BYTES });
          } catch (error) {
            if (error?.code === "ls_response_too_large") partial = true;
            continue;
          }
          const summaries = body.trajectorySummaries;
          if (!summaries || typeof summaries !== "object" || Array.isArray(summaries)) continue;
          accepted = true;
          respondingEndpoints.push(endpoint);
          if (Object.keys(summaries).length >= 50) partial = true;
          for (const [id, value] of Object.entries(summaries)) {
            if (entries.size >= CONTENT_INDEX_ENTRIES) {
              partial = true;
              break;
            }
            const description = contentDescription(id, value);
            if (!description) {
              partial = true;
              continue;
            }
            if (entries.has(id) || ambiguous.has(id)) {
              entries.delete(id);
              ambiguous.add(id);
              partial = true;
            } else {
              entries.set(id, { endpoint, description });
            }
          }
          break;
        }
        if (!accepted) {
          partial = true;
          anyUnreachable = true;
        }
      }
      return { entries, partial, ambiguous, respondingEndpoints, anyUnreachable };
    };
    const first = await this.#discoverCandidates({ signal, maxAgeMs: CONTENT_INDEX_DISCOVERY_MAX_AGE_MS });
    let scanned = await scanCandidates(first.candidates);
    if (first.fromCache && (scanned.respondingEndpoints.length === 0 || scanned.anyUnreachable) && !signal.aborted) {
      this.#invalidateDiscoveryCache(first.generation);
      const refreshed = await this.#discoverCandidates({ signal, forceRefresh: true });
      scanned = await scanCandidates(refreshed.candidates);
    }
    if (signal.aborted) throw failure("ls_cancelled");
    if (!scanned.respondingEndpoints.length) throw failure("ls_host_unavailable");
    return {
      entries: scanned.entries,
      partial: scanned.partial,
      ambiguous: scanned.ambiguous,
      respondingEndpoints: scanned.respondingEndpoints,
    };
  }

  async listContentIndex({ signal } = {}) {
    return withLinkedAbortSignal({
      signals: [this.closeController.signal, signal],
      timeoutMs: this.timeoutMs,
    }, async ({ signal: deadline }) => {
      const { entries, partial } = await this.#contentIndex(deadline);
      return { conversations: [...entries.values()].map(entry => entry.description), partial };
    });
  }

  async readContentTail(target, { signal, verifyColdTarget } = {}) {
    return withLinkedAbortSignal({
      signals: [this.closeController.signal, signal],
      timeoutMs: this.timeoutMs,
    }, async ({ signal: deadline }) => {
      const id = requireText(target?.conversation_id, "conversation_id", 256);
      const { entries, ambiguous, respondingEndpoints } = await this.#contentIndex(deadline);
      let match = entries.get(id);
      let cold = false;
      if (!match && !ambiguous.has(id) && respondingEndpoints.length === 1 && typeof verifyColdTarget === "function"
        && await verifyColdTarget(deadline) === true && !deadline.aborted) {
        const endpoint = respondingEndpoints[0];
        await this.request(endpoint, "GetCascadeTrajectoryGeneratorMetadata", { cascadeId: id }, deadline, { discardBody: true });
        const refreshed = await this.request(endpoint, "GetAllCascadeTrajectories", {}, deadline, { maxResponseBytes: CONTENT_INDEX_BYTES });
        const row = refreshed.trajectorySummaries;
        if (row && typeof row === "object" && !Array.isArray(row) && Object.hasOwn(row, id)) {
          const description = contentDescription(id, row[id]);
          if (description && Number.isSafeInteger(row[id].stepCount) && row[id].stepCount > 0) {
            match = { endpoint, description };
            cold = true;
          }
        }
      }
      if (!match) throw failure("ls_target_unavailable");
      const { endpoint, description } = match;
      const offsets = [...new Set([CONTENT_TAIL_STEPS, 32, 8].map(count => Math.max(0, description.step_count - count)))];
      let offset;
      let raw;
      for (const start of offsets) {
        try {
          raw = await this.request(endpoint, "GetCascadeTrajectorySteps", { cascadeId: id, stepOffset: start }, deadline,
            { maxResponseBytes: CONTENT_TAIL_BYTES });
          offset = start;
          break;
        } catch (error) {
          if (error?.code !== "ls_response_too_large" || deadline.aborted) throw error;
        }
      }
      if (raw === undefined) throw failure("ls_response_too_large");
      const { steps } = compactAntigravitySteps(raw, offset);
      if (steps.length > CONTENT_TAIL_STEPS || steps.some((step, index) => step.index !== offset + index
        || ((cold || step.cascade_id) && step.cascade_id !== id)
        || ((cold || step.trajectory_id) && step.trajectory_id !== description.trajectory_id))) {
        throw failure("ls_invalid_steps");
      }
      const observedStep = steps.findLast(step => ["CORTEX_STEP_TYPE_PLANNER_RESPONSE", "planner_response"].includes(step.type)
        && typeof step.model === "string");
      let current;
      let catalog;
      if (deadline.aborted) throw failure("ls_cancelled");
      await withLinkedAbortSignal({ signals: [deadline], timeoutMs: 1200 }, async ({ signal: metadataSignal }) => {
        await Promise.all([
          readAntigravityRendererModel(target, endpoint, { signal: metadataSignal, WebSocketImpl: this.WebSocketImpl, fetchImpl: this.fetchImpl })
            .then(value => { current = value; }, () => {}),
          this.request(endpoint, "GetCascadeModelConfigData", {}, metadataSignal, { maxResponseBytes: 256 * 1024 })
            .then(value => { catalog = value?.clientModelConfigs; }, () => {}),
        ]);
      });
      if (deadline.aborted) throw failure("ls_cancelled");
      const named = model => {
        if (typeof model !== "string" || model === "unknown") return undefined;
        const matches = Array.isArray(catalog) ? catalog.filter(entry => entry?.modelOrAlias?.model === model || entry?.modelId === model) : [];
        return matches.length === 1 && typeof matches[0].label === "string" ? matches[0].label : model;
      };
      const selection = named(current?.model);
      const invocation = named(observedStep?.model);
      return { description, steps, omitted_earlier: offset > 0, partial: offset + steps.length < description.step_count,
        current_selection: selection, current_selection_at: selection ? current?.observed_at : undefined,
        last_invocation: invocation, last_invocation_at: invocation ? observedStep.started_at ?? observedStep.timestamp : undefined };
    });
  }

  #rememberInvocation(cacheKey, record) {
    if (this.lastKnownInvocations.has(cacheKey)) {
      this.lastKnownInvocations.delete(cacheKey);
    } else if (this.lastKnownInvocations.size >= MODEL_CACHE_LIMIT) {
      const oldest = this.lastKnownInvocations.keys().next().value;
      if (oldest !== undefined) this.lastKnownInvocations.delete(oldest);
    }
    this.lastKnownInvocations.set(cacheKey, record);
  }

  async describeModel(target, { signal, description, kind } = {}) {
    const source = kind === "current_selection" ? "antigravity_renderer_model_selection" : "antigravity_ls_model_usage";
    const missing = (code, extra = {}) => ({ model: "unknown", source, code, ...extra });
    return withLinkedAbortSignal({ signals: [signal], timeoutMs: 1500 }, async ({ signal: operationSignal }) => {
      const endpoint = this.endpoints.get(target?.conversation_id);
      if (this.closed || operationSignal.aborted || description?.cascade_id !== target?.conversation_id
        || typeof description?.trajectory_id !== "string" || description.trajectory_id !== endpoint?.trajectory_id
        || !Number.isFinite(endpoint?.observed_at) || Date.now() - endpoint.observed_at < 0 || Date.now() - endpoint.observed_at > 8000) return missing("model_observation_unavailable");
      if (kind === "current_selection") return readAntigravityRendererModel(target, endpoint, {
        fetchImpl: this.fetchImpl, WebSocketImpl: this.WebSocketImpl, signal: operationSignal,
      });
      const trajectoryUpdatedAt = typeof description?.updated_at === "string" && Number.isFinite(Date.parse(description.updated_at))
        ? description.updated_at
        : undefined;
      const cacheKey = `${target.conversation_id}\0${description.trajectory_id}`;
      if (kind !== "last_invocation" || !Number.isSafeInteger(description.step_count) || description.step_count < 1) {
        return missing("model_tail_unavailable", trajectoryUpdatedAt ? { trajectory_updated_at: trajectoryUpdatedAt } : {});
      }
      const inspectWindow = async (windowSize, maxBytes, windowSignal = operationSignal) => {
        const offset = Math.max(0, description.step_count - windowSize);
        const body = await this.request(
          endpoint,
          "GetCascadeTrajectorySteps",
          { cascadeId: target.conversation_id, stepOffset: offset },
          windowSignal,
          ...(maxBytes !== undefined ? [{ maxResponseBytes: maxBytes }] : []),
        );
        if (!Array.isArray(body.steps) || body.steps.length > windowSize) return { mismatch: true, offset };
        let latest = null;
        let latestStepAt;
        for (const [index, step] of body.steps.entries()) {
          const identity = step.metadata?.sourceTrajectoryStepInfo;
          if (identity?.cascadeId !== target.conversation_id || identity?.trajectoryId !== description.trajectory_id
            || identity.stepIndex !== offset + index) return { mismatch: true, offset };
          const stepAt = step.metadata?.completedAt ?? step.metadata?.startedAt ?? step.metadata?.createdAt;
          if (typeof stepAt === "string" && Number.isFinite(Date.parse(stepAt))) latestStepAt = stepAt;
          const modelName = step.metadata?.modelUsage?.model;
          if (typeof modelName === "string" && modelName.trim() && modelName.trim().toLowerCase() !== "unknown") {
            latest = { step, index: identity.stepIndex };
          }
          if (isUserInputStep(step)) {
            const observedConfig = extractValidCascadeConfig(step);
            if (observedConfig) {
              this.#rememberCascadeConfig(cacheKey, identity.stepIndex, observedConfig);
            }
          }
        }
        return { mismatch: false, offset, count: body.steps.length, latest, latestStepAt, steps: body.steps };
      };
      try {
        const fast = await inspectWindow(MODEL_FAST_TAIL_STEPS);
        if (fast.mismatch) return missing("model_tail_mismatch");
        const effectiveStatus = typeof description.status === "string" ? description.status : endpoint.status;
        const effectiveTermination = description.latest_executor_termination_reason ?? endpoint.latest_executor_termination_reason;
        const executionFailure = evaluateAntigravityExecutionFailure({
          steps: fast.steps,
          status: effectiveStatus,
          terminationReason: effectiveTermination,
        });
        const failureMeta = executionFailure ? { execution_failure: executionFailure } : {};
        let chosen = fast;
        let latestStepAt = fast.latestStepAt;
        if (!fast.latest && fast.offset > 0 && !operationSignal.aborted) {
          const deepLinked = createLinkedAbortSignal({ signals: [operationSignal], timeoutMs: 350 });
          try {
            const deep = await inspectWindow(MODEL_DEEP_TAIL_STEPS, CONTENT_TAIL_BYTES, deepLinked.signal);
            if (!deep.mismatch) {
              if (deep.latestStepAt && !latestStepAt) latestStepAt = deep.latestStepAt;
              if (deep.latest) chosen = deep;
            }
          } catch {
            // 深尾回探超时、过大或并发步进漂移时局部收敛，保留快路径的 execution_failure 与缓存保底
          } finally {
            deepLinked.cleanup();
          }
        }
        const timingMeta = {
          ...(latestStepAt ? { latest_step_at: latestStepAt } : {}),
          ...(trajectoryUpdatedAt ? { trajectory_updated_at: trajectoryUpdatedAt } : {}),
          ...failureMeta,
        };
        if (chosen.latest) {
          const record = {
            model: chosen.latest.step.metadata.modelUsage.model,
            source,
            field: "steps.metadata.modelUsage.model",
            observed_at: new Date().toISOString(),
            conversation_id: target.conversation_id,
            trajectory_id: description.trajectory_id,
            step_index: chosen.latest.index,
            tail_offset: chosen.offset,
            tail_count: chosen.count,
            observation_freshness: "live_tail",
            ...(latestStepAt ? { latest_step_at: latestStepAt } : {}),
            ...(trajectoryUpdatedAt ? { trajectory_updated_at: trajectoryUpdatedAt } : {}),
            ...(typeof chosen.latest.step.metadata.createdAt === "string" ? { step_created_at: chosen.latest.step.metadata.createdAt } : {}),
            ...(typeof chosen.latest.step.metadata.startedAt === "string" ? { step_started_at: chosen.latest.step.metadata.startedAt } : {}),
            ...(typeof chosen.latest.step.metadata.completedAt === "string" ? { step_completed_at: chosen.latest.step.metadata.completedAt } : {}),
            ...(typeof chosen.latest.step.metadata.modelUsage.apiProvider === "string" ? { provider: chosen.latest.step.metadata.modelUsage.apiProvider } : {}),
          };
          this.#rememberInvocation(cacheKey, record);
          return { ...record, ...failureMeta };
        }
        const cached = this.lastKnownInvocations.get(cacheKey);
        if (cached) {
          this.#rememberInvocation(cacheKey, cached);
          return {
            ...cached,
            observed_at: new Date().toISOString(),
            observation_freshness: "cached_last_known",
            ...timingMeta,
          };
        }
        return missing("model_tail_unavailable", timingMeta);
      } catch {
        return missing(operationSignal.aborted ? "model_observation_timeout" : "model_observation_unavailable",
          trajectoryUpdatedAt ? { trajectory_updated_at: trajectoryUpdatedAt } : {});
      }
    });
  }

  async describeModelCatalog(target, { signal, description, model } = {}) {
    const source = "antigravity_ls_model_config_data";
    const missing = code => ({ catalog_source: source, catalog_code: code });
    const endpoint = this.endpoints.get(target?.conversation_id);
    if (this.closed || signal?.aborted || typeof model !== "string" || !model.trim() || model === "unknown"
      || description?.cascade_id !== target?.conversation_id || description?.trajectory_id !== endpoint?.trajectory_id
      || !Number.isFinite(endpoint?.observed_at) || Date.now() - endpoint.observed_at < 0 || Date.now() - endpoint.observed_at > 8000) return missing("model_catalog_unavailable");
    return withLinkedAbortSignal({ signals: [signal], timeoutMs: 1500 }, async ({ signal: operationSignal }) => {
      try {
        const body = await this.request(endpoint, "GetCascadeModelConfigData", {}, operationSignal);
        const configs = body.clientModelConfigs;
        if (!Array.isArray(configs) || configs.length > 512) return missing("model_catalog_unavailable");
        const matches = configs.filter(config => config.modelOrAlias?.model === model);
        if (matches.length !== 1) return missing("model_catalog_match_missing");
        return {
          catalog_source: source, catalog_observed_at: new Date().toISOString(),
          catalog_field: "clientModelConfigs.modelOrAlias.model",
          ...(typeof matches[0].modelId === "string" ? { catalog_model_id: matches[0].modelId } : {}),
          ...(typeof matches[0].label === "string" ? { catalog_label: matches[0].label } : {}),
        };
      } catch {
        return missing(operationSignal.aborted ? "model_observation_timeout" : "model_catalog_unavailable");
      }
    });
  }

  async describeHost({ signal } = {}) {
    const source = "antigravity_ls";
    if (this.closed) return { source, host_online: "unknown", code: "ls_closed" };
    if (signal?.aborted) return { source, host_online: "unknown", code: "ls_cancelled" };
    const controller = new AbortController();
    const operationLinked = createLinkedAbortSignal({ signals: [this.closeController.signal, signal] });
    const operationSignal = operationLinked.signal;
    const onAbort = () => controller.abort(this.closed ? "ls_closed" : "ls_cancelled");
    operationSignal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort("ls_timeout"), Math.min(this.timeoutMs, 8000));
    const aborted = new Promise((resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(failure(controller.signal.reason)), { once: true });
    });
    let instanceCount;
    const probeHostCandidates = async candidates => {
      if (!Array.isArray(candidates)) throw failure("ls_discovery_failed");
      instanceCount = candidates.length;
      if (!instanceCount) return { source, host_online: false, instance_count: 0, code: "ls_process_not_found" };
      const probes = candidates
        .filter(candidate => Array.isArray(candidate.ports) && candidate.ports.length > 0)
        .map(async candidate => {
          const knownHub = getKnownHubPorts(candidate);
          const orderedPorts = knownHub
            ? [knownHub.httpPort, ...candidate.ports.filter(port => port !== knownHub.httpPort && port !== knownHub.httpsPort)]
            : candidate.ports;
          let lastError;
          for (const port of orderedPorts) {
            if (controller.signal.aborted || this.closed) throw failure(this.closed ? "ls_closed" : controller.signal.reason);
            try {
              await Promise.race([this.request({ pid: candidate.pid, csrf: candidate.csrf, port }, "GetAllCascadeTrajectories", {}, controller.signal), aborted]);
              return candidate.pid;
            } catch (error) {
              lastError = error;
            }
          }
          throw lastError ?? failure("ls_host_unavailable");
        });
      if (!probes.length) return { source, host_online: "unknown", instance_count: instanceCount, code: "ls_endpoint_not_found" };
      const pid = await Promise.any(probes);
      if (controller.signal.aborted || this.closed) return { source, host_online: "unknown", instance_count: instanceCount, code: this.closed ? "ls_closed" : controller.signal.reason };
      return { source, host_online: true, instance_count: instanceCount, responding_pid: pid };
    };
    try {
      const first = await Promise.race([this.#discoverCandidates({ signal: controller.signal }), aborted]);
      try {
        const result = await probeHostCandidates(first.candidates);
        if (first.fromCache && result.host_online !== true && !controller.signal.aborted && !this.closed) {
          this.#invalidateDiscoveryCache(first.generation);
          instanceCount = undefined;
          const refreshed = await Promise.race([this.#discoverCandidates({ signal: controller.signal, forceRefresh: true }), aborted]);
          return await probeHostCandidates(refreshed.candidates);
        }
        return result;
      } catch (probeError) {
        if (first.fromCache && !controller.signal.aborted && !this.closed) {
          this.#invalidateDiscoveryCache(first.generation);
          instanceCount = undefined;
          const refreshed = await Promise.race([this.#discoverCandidates({ signal: controller.signal, forceRefresh: true }), aborted]);
          return await probeHostCandidates(refreshed.candidates);
        }
        throw probeError;
      }
    } catch {
      const code = controller.signal.aborted ? controller.signal.reason : instanceCount === undefined ? "ls_discovery_failed" : "ls_host_unavailable";
      return { source, host_online: "unknown", ...(instanceCount === undefined ? {} : { instance_count: instanceCount }), code };
    } finally {
      clearTimeout(timer);
      operationSignal.removeEventListener("abort", onAbort);
      operationLinked.cleanup();
      controller.abort("ls_probe_finished");
    }
  }

  async call(method, payload, { target, signal, onRequestStarted } = {}) {
    if (method !== "SendUserCascadeMessage" || payload?.cascadeId !== target?.conversation_id) throw Object.assign(failure("ls_target_mismatch"), { requestSent: false });
    let endpoint;
    try { ({ endpoint } = await this.resolve(target, { signal })); } catch (error) { error.requestSent = false; throw error; }
    if (signal?.aborted || this.closed) throw Object.assign(failure("ls_cancelled"), { requestSent: false });
    onRequestStarted?.();
    return this.request(endpoint, method, payload, signal);
  }

  async readSteps(target, { stepOffset = 0, signal } = {}) {
    requireInteger(stepOffset, "stepOffset", 0);
    const { endpoint } = await this.resolve(target, { signal });
    const body = await this.request(endpoint, "GetCascadeTrajectorySteps", { cascadeId: target.conversation_id, stepOffset }, signal);
    return compactAntigravitySteps(body, stepOffset);
  }

  #rememberCascadeConfig(cacheKey, stepIndex, config) {
    const existing = this.lastKnownCascadeConfigs.get(cacheKey);
    if (existing && existing.stepIndex > stepIndex) return;
    if (this.lastKnownCascadeConfigs.has(cacheKey)) {
      this.lastKnownCascadeConfigs.delete(cacheKey);
    } else if (this.lastKnownCascadeConfigs.size >= MODEL_RECOVERY_CACHE_LIMIT) {
      const oldest = this.lastKnownCascadeConfigs.keys().next().value;
      if (oldest !== undefined) this.lastKnownCascadeConfigs.delete(oldest);
    }
    this.lastKnownCascadeConfigs.set(cacheKey, { stepIndex, config });
  }

  #rememberRecoveryCooldown(cacheKey, nowMs) {
    if (this.recoveryCooldowns.has(cacheKey)) {
      this.recoveryCooldowns.delete(cacheKey);
    } else if (this.recoveryCooldowns.size >= MODEL_RECOVERY_CACHE_LIMIT) {
      const oldest = this.recoveryCooldowns.keys().next().value;
      if (oldest !== undefined) this.recoveryCooldowns.delete(oldest);
    }
    this.recoveryCooldowns.set(cacheKey, nowMs);
  }

  async #findCascadeConfigFromGeneratorMetadata(endpoint, cascadeId, trajectoryId, { prevStepCount = 0, signal } = {}) {
    if (this.closed || signal?.aborted) return null;
    const currentEndpoint = this.endpoints.get(cascadeId);
    if (currentEndpoint && currentEndpoint.trajectory_id !== trajectoryId) return null;
    const probeMaxBytes = Math.min(this.maxResponseBytes, MODEL_RECOVERY_GENMETA_PROBE_BYTES);
    const extractFromList = list => {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const entry = list[i];
        let stepIndex = -1;
        if (Array.isArray(entry?.stepIndices) && entry.stepIndices.length > 0) {
          let validIndices = true;
          let maxIdx = -1;
          for (const idx of entry.stepIndices) {
            if (!Number.isSafeInteger(idx) || idx < 0) {
              validIndices = false;
              break;
            }
            if (idx > maxIdx) maxIdx = idx;
          }
          if (!validIndices || (prevStepCount > 0 && maxIdx >= prevStepCount)) continue;
          stepIndex = maxIdx;
        }
        const config = extractCascadeConfigFromGeneratorMetadata(entry);
        if (config) return { stepIndex, config };
      }
      return null;
    };
    const probeOffset = async (offset, maxBytes) => {
      if (this.closed || signal?.aborted) return { kind: "abort" };
      try {
        const body = await this.request(
          endpoint,
          "GetCascadeTrajectoryGeneratorMetadata",
          { cascadeId, generatorMetadataOffset: offset },
          signal,
          { maxResponseBytes: maxBytes },
        );
        if (Array.isArray(body?.generatorMetadata) && body.generatorMetadata.length > 0) {
          return { kind: "hit", list: body.generatorMetadata };
        }
        return { kind: "empty" };
      } catch (error) {
        if (error?.code === "ls_cancelled" || this.closed || signal?.aborted) return { kind: "abort" };
        if (error?.code === "ls_response_too_large") return { kind: "too_large" };
        return { kind: "error" };
      }
    };

    let probes = 0;
    let lo = 0;
    let hi = null;
    if (prevStepCount <= 32) {
      const first = await probeOffset(0, probeMaxBytes);
      probes += 1;
      if (first.kind === "hit") return extractFromList(first.list);
      if (first.kind !== "too_large") return null;
      lo = 1;
    }

    const maxUpper = Math.max(prevStepCount + 16, 1_000_000);
    let cursor = Math.max(lo, Math.max(1, Math.floor(prevStepCount / 4)));
    while (hi === null && probes < MODEL_RECOVERY_GENMETA_MAX_PROBES) {
      const result = await probeOffset(cursor, probeMaxBytes);
      probes += 1;
      if (result.kind === "hit") return extractFromList(result.list);
      if (result.kind === "abort" || result.kind === "error") return null;
      if (result.kind === "empty") {
        hi = cursor;
        break;
      }
      lo = cursor + 1;
      if (cursor >= maxUpper) break;
      cursor = Math.min(maxUpper, Math.max(lo, cursor * 2));
    }

    while (hi !== null && lo < hi && probes < MODEL_RECOVERY_GENMETA_MAX_PROBES) {
      const mid = Math.floor((lo + hi) / 2);
      const result = await probeOffset(mid, probeMaxBytes);
      probes += 1;
      if (result.kind === "hit") return extractFromList(result.list);
      if (result.kind === "abort" || result.kind === "error") return null;
      if (result.kind === "empty") {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }

    if (hi !== null && hi > 0 && lo >= hi && this.maxResponseBytes > probeMaxBytes && probes < MODEL_RECOVERY_GENMETA_MAX_PROBES) {
      const lastTry = await probeOffset(hi - 1, Math.min(this.maxResponseBytes, 4 * 1024 * 1024));
      if (lastTry.kind === "hit") return extractFromList(lastTry.list);
    }
    return null;
  }

  async #findRecoverableCascadeConfig(endpoint, cascadeId, trajectoryId, { matchedUserStepIndex, lastUserStepIndex, prevStepCount = 0, signal } = {}) {
    const cacheKey = `${cascadeId}\0${trajectoryId}`;
    const upperBound = Number.isSafeInteger(matchedUserStepIndex) && matchedUserStepIndex > 0 ? matchedUserStepIndex : 0;
    let foundStepIndex = -1;
    let foundConfig = null;
    const probeOffsets = [];
    const seenOffsets = new Set();
    const pushOffset = offset => {
      if (!Number.isSafeInteger(offset) || offset < 0) return;
      if (upperBound > 0 && offset >= upperBound) return;
      if (seenOffsets.has(offset)) return;
      seenOffsets.add(offset);
      probeOffsets.push(offset);
    };
    // 优先精准命中上一条 USER_INPUT，避免真实 LS 无 limit 参数时向前多拉大工具链撞响应上限
    if (Number.isSafeInteger(lastUserStepIndex) && lastUserStepIndex >= 0 && (upperBound === 0 || lastUserStepIndex < upperBound)) {
      pushOffset(lastUserStepIndex);
    }
    if (upperBound > 0) {
      for (const span of [32, 96, MODEL_RECOVERY_LOOKBACK_STEPS]) {
        pushOffset(Math.max(0, upperBound - span));
      }
    }
    for (const offset of probeOffsets) {
      if (this.closed || signal?.aborted) return null;
      let body;
      try {
        body = await this.request(
          endpoint,
          "GetCascadeTrajectorySteps",
          { cascadeId, stepOffset: offset },
          signal,
          { maxResponseBytes: this.maxResponseBytes },
        );
      } catch (error) {
        if (error?.code === "ls_cancelled" || this.closed || signal?.aborted) return null;
        // 真实 LS 无 limit 参数，前翻过远撞响应用尽时停止继续前翻，回退同轨迹缓存或生成器元数据
        break;
      }
      if (!Array.isArray(body?.steps) || !body.steps.length) continue;
      for (let i = body.steps.length - 1; i >= 0; i -= 1) {
        const step = body.steps[i];
        const identity = step?.metadata?.sourceTrajectoryStepInfo;
        if (identity?.cascadeId !== cascadeId || identity?.trajectoryId !== trajectoryId) continue;
        const stepIdx = Number.isSafeInteger(identity.stepIndex) ? identity.stepIndex : offset + i;
        if (upperBound > 0 && stepIdx >= upperBound) continue;
        if (!isUserInputStep(step)) continue;
        const config = extractValidCascadeConfig(step);
        if (config) {
          foundStepIndex = stepIdx;
          foundConfig = config;
          this.#rememberCascadeConfig(cacheKey, foundStepIndex, config);
          break;
        }
      }
      if (foundConfig) break;
    }
    const cached = this.lastKnownCascadeConfigs.get(cacheKey);
    if (cached && (!foundConfig || cached.stepIndex > foundStepIndex)) {
      return structuredClone(cached.config);
    }
    if (foundConfig) return foundConfig;
    // 兜底：长对话最近 256 步 USER_INPUT 均丢去 userConfig/lastUserConfig 且冷启动无缓存时，
    // 按 generatorMetadataOffset 有界二分提取同轨迹最近一次真实执行的 plannerConfig（零改模）
    const fromGenMeta = await this.#findCascadeConfigFromGeneratorMetadata(endpoint, cascadeId, trajectoryId, {
      prevStepCount: upperBound > 0 ? upperBound : prevStepCount,
      signal,
    });
    if (fromGenMeta?.config) {
      this.#rememberCascadeConfig(cacheKey, Math.max(0, fromGenMeta.stepIndex), fromGenMeta.config);
      return structuredClone(fromGenMeta.config);
    }
    return null;
  }

  schedulePlanModelRecoveryIfNeeded(target, { deliveryId, description } = {}) {
    if (this.closed) return null;
    const task = this.recoverPlanModelIfNeeded(target, { deliveryId, description }).catch(() => ({ recovered: false, reason: "recovery_failed" }));
    this.activeRecoveries.add(task);
    void task.finally(() => {
      this.activeRecoveries.delete(task);
    });
    return task;
  }

  async recoverPlanModelIfNeeded(target, { deliveryId, description, signal } = {}) {
    if (this.closed || signal?.aborted || !this.postSendCheckDelaysMs.length) return { recovered: false, reason: "skipped" };
    const cascadeId = target?.conversation_id;
    const trajectoryId = description?.trajectory_id;
    if (typeof cascadeId !== "string" || !cascadeId || typeof trajectoryId !== "string" || !trajectoryId) {
      return { recovered: false, reason: "missing_identity" };
    }
    if (typeof deliveryId !== "string" || !deliveryId) return { recovered: false, reason: "missing_delivery_id" };
    const endpoint = this.endpoints.get(cascadeId);
    if (!endpoint || endpoint.trajectory_id !== trajectoryId) return { recovered: false, reason: "endpoint_missing" };
    const latestStatus = typeof endpoint.status === "string" ? endpoint.status : description?.status;
    if ((typeof description?.status === "string" && RUNNING_STATUS_SET.has(description.status))
      || (typeof latestStatus === "string" && RUNNING_STATUS_SET.has(latestStatus))) {
      return { recovered: false, reason: "target_running" };
    }
    const prevStepCount = Math.max(
      Number.isSafeInteger(description?.step_count) && description.step_count >= 0 ? description.step_count : 0,
      Number.isSafeInteger(endpoint.step_count) && endpoint.step_count >= 0 ? endpoint.step_count : 0,
    );
    const probeOffsets = prevStepCount > 0 ? [prevStepCount, Math.max(0, prevStepCount - 2)] : [0];
    const linked = createLinkedAbortSignal({
      signals: [this.closeController.signal, signal],
      timeoutMs: Math.min(this.timeoutMs, MODEL_RECOVERY_TIMEOUT_MS),
    });
    const opSignal = linked.signal;
    try {
      let matchedUserStepIndex = -1;
      let hitPlanModelError = false;
      let anyProbeSucceeded = false;
      for (const delayMs of this.postSendCheckDelaysMs) {
        if (delayMs > 0) {
          const slept = await unrefSleep(delayMs, opSignal);
          if (!slept || this.closed || opSignal.aborted) return { recovered: false, reason: "aborted" };
        }
        let body = null;
        let usedOffset = probeOffsets[0];
        let userPos = -1;
        let atPrevBody = null;
        for (const candidateOffset of probeOffsets) {
          if (this.closed || opSignal.aborted) return { recovered: false, reason: "aborted" };
          let fetched;
          try {
            fetched = await this.request(
              endpoint,
              "GetCascadeTrajectorySteps",
              { cascadeId, stepOffset: candidateOffset },
              opSignal,
              { maxResponseBytes: this.maxResponseBytes },
            );
          } catch (error) {
            if (error?.code === "ls_cancelled" || this.closed || opSignal.aborted) return { recovered: false, reason: "aborted" };
            continue;
          }
          anyProbeSucceeded = true;
          if (!Array.isArray(fetched?.steps)) continue;
          if (candidateOffset === prevStepCount && atPrevBody === null) {
            atPrevBody = fetched;
          }
          let pos = -1;
          for (let i = fetched.steps.length - 1; i >= 0; i -= 1) {
            const step = fetched.steps[i];
            const identity = step?.metadata?.sourceTrajectoryStepInfo;
            if (identity && (identity.cascadeId !== cascadeId || identity.trajectoryId !== trajectoryId)) continue;
            if (step?.userInput?.clientMessageId === deliveryId) {
              pos = i;
              matchedUserStepIndex = Number.isSafeInteger(identity?.stepIndex) ? identity.stepIndex : candidateOffset + i;
              break;
            }
          }
          body = fetched;
          usedOffset = candidateOffset;
          userPos = pos;
          if (userPos !== -1) break;
        }
        if (userPos !== -1 && body && Array.isArray(body.steps)) {
          const nextStep = body.steps[userPos + 1];
          if (!nextStep) continue;
          const nextIdentity = nextStep.metadata?.sourceTrajectoryStepInfo;
          if (nextIdentity && (nextIdentity.cascadeId !== cascadeId || nextIdentity.trajectoryId !== trajectoryId)) {
            return { recovered: false, reason: "identity_mismatch" };
          }
          const classified = classifyAntigravityErrorStep(nextStep);
          if (classified?.code === "plan_model_not_specified") {
            // 防覆盖用户刚手动切模继续：若报错步之后已出现任何非错误步（新输入/新回复/新工具），立即放弃补发旧配置
            const trailingSteps = body.steps.slice(userPos + 2);
            if (trailingSteps.some(step => step && typeof step === "object" && !isErrorStep(step) && !ERROR_STATUS_SET.has(step.status))) {
              return { recovered: false, reason: "already_progressed" };
            }
            hitPlanModelError = true;
            break;
          }
          return { recovered: false, reason: classified ? `other_error:${classified.code}` : "executor_started", probe_offset: usedOffset };
        }
        // 兼容 Antigravity 2.38+ 裸报错形态：缺失模型配置时 SendUserCascadeMessage 返 HTTP 200 后
        // 在 preInvocationHooks(message_delivery) 写入 USER_INPUT 前即失败，仅在 stepIndex >= prevStepCount 追加裸 ERROR_MESSAGE
        if (atPrevBody && Array.isArray(atPrevBody.steps) && atPrevBody.steps.length > 0) {
          const newSteps = [];
          for (let i = 0; i < atPrevBody.steps.length; i += 1) {
            const step = atPrevBody.steps[i];
            const identity = step?.metadata?.sourceTrajectoryStepInfo;
            if (identity && (identity.cascadeId !== cascadeId || identity.trajectoryId !== trajectoryId)) {
              return { recovered: false, reason: "identity_mismatch" };
            }
            const stepIdx = Number.isSafeInteger(identity?.stepIndex) ? identity.stepIndex : prevStepCount + i;
            if (stepIdx < prevStepCount) continue;
            newSteps.push({ step, stepIdx });
          }
          if (!newSteps.length) continue;
          let barePlanModelPos = -1;
          let firstOtherErrorCode = null;
          for (let i = 0; i < newSteps.length; i += 1) {
            const classified = classifyAntigravityErrorStep(newSteps[i].step);
            if (classified?.code === "plan_model_not_specified") {
              if (barePlanModelPos === -1) barePlanModelPos = i;
            } else if (classified && !firstOtherErrorCode) {
              firstOtherErrorCode = classified.code;
            }
          }
          if (barePlanModelPos !== -1) {
            const afterBareError = newSteps.slice(barePlanModelPos + 1);
            if (afterBareError.some(({ step }) => step && typeof step === "object" && !isErrorStep(step) && !ERROR_STATUS_SET.has(step.status))) {
              return { recovered: false, reason: "already_progressed" };
            }
            const beforeBareError = newSteps.slice(0, barePlanModelPos);
            if (beforeBareError.some(({ step }) => step && typeof step === "object" && !isErrorStep(step) && !ERROR_STATUS_SET.has(step.status))) {
              continue;
            }
            matchedUserStepIndex = newSteps[barePlanModelPos].stepIdx;
            hitPlanModelError = true;
            break;
          }
          const allErrors = newSteps.every(({ step }) => isErrorStep(step) || ERROR_STATUS_SET.has(step?.status));
          if (allErrors && firstOtherErrorCode) {
            return { recovered: false, reason: `other_error:${firstOtherErrorCode}`, probe_offset: prevStepCount };
          }
        }
      }
      if (!anyProbeSucceeded) return { recovered: false, reason: "probe_failed" };
      if (!hitPlanModelError) return { recovered: false, reason: "no_plan_model_error" };

      const cacheKey = `${cascadeId}\0${trajectoryId}`;
      if (this.recoveryInFlight.has(cacheKey)) {
        return { recovered: false, reason: "joined_inflight" };
      }
      const nowMs = this.now();
      const lastAttempt = this.recoveryCooldowns.get(cacheKey);
      if (lastAttempt !== undefined && this.modelRecoveryCooldownMs > 0 && nowMs - lastAttempt >= 0 && nowMs - lastAttempt < this.modelRecoveryCooldownMs) {
        return { recovered: false, reason: "cooldown_active" };
      }

      const task = (async () => {
        const lastUserStepIdx = Number.isSafeInteger(endpoint.last_user_input_step_index) && endpoint.last_user_input_step_index >= 0
          ? endpoint.last_user_input_step_index
          : (Number.isSafeInteger(description?.last_user_input_step_index) && description.last_user_input_step_index >= 0
            ? description.last_user_input_step_index
            : -1);
        const recoveredConfig = await this.#findRecoverableCascadeConfig(endpoint, cascadeId, trajectoryId, {
          matchedUserStepIndex,
          lastUserStepIndex: lastUserStepIdx,
          prevStepCount,
          signal: opSignal,
        });
        if (!recoveredConfig || this.closed || opSignal.aborted) {
          return { recovered: false, reason: "no_recoverable_config" };
        }
        this.#rememberRecoveryCooldown(cacheKey, this.now());
        await this.request(endpoint, "SendUserCascadeMessage", {
          cascadeId,
          items: [{ text: PLAN_MODEL_RECOVERY_TEXT }],
          clientMessageId: `${deliveryId}${PLAN_MODEL_RECOVERY_SUFFIX}`,
          deliveryStrategy: "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION",
          blocking: false,
          cascadeConfig: recoveredConfig,
        }, opSignal);
        return { recovered: true };
      })();
      this.recoveryInFlight.set(cacheKey, task);
      try {
        return await task;
      } finally {
        if (this.recoveryInFlight.get(cacheKey) === task) this.recoveryInFlight.delete(cacheKey);
      }
    } catch {
      return { recovered: false, reason: "recovery_failed" };
    } finally {
      linked.cleanup();
    }
  }

  async close() {
    this.closed = true;
    this.closeController.abort();
    const pendingRecoveries = [...this.activeRecoveries];
    if (pendingRecoveries.length) {
      await Promise.allSettled(pendingRecoveries);
    }
    this.discoveryCache = null;
    this.endpoints.clear();
    this.lastKnownInvocations.clear();
    this.lastKnownCascadeConfigs.clear();
    this.recoveryCooldowns.clear();
    this.recoveryInFlight.clear();
    this.activeRecoveries.clear();
  }
}
