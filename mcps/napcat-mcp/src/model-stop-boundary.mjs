const hostedExecutionItemTypes = new Set([
  "mcp_call", "code_interpreter_call",
  "image_generation_call", "computer_call", "shell_call", "apply_patch_call",
]);
const clientExecutableItemTypes = new Set(["function_call", "custom_tool_call", "local_shell_call"]);
const hostedReadItemTypes = new Set(["web_search_call", "file_search_call", "mcp_list_tools", "tool_search_call"]);
const knownNonExecutableOutputItemTypes = new Set(["message", "reasoning", "compaction", "compaction_summary",
  "compaction_trigger", "context_compaction", ...hostedReadItemTypes]);
const responseLifecycleEvents = new Set([
  "response.created", "response.in_progress", "response.queued",
  "response.completed", "response.failed", "response.incomplete",
  "response.output_item.added", "response.output_item.done",
  "response.interrupt.accepted", "response.output_item.interrupted",
]);
const responseOutputEvent = /^response\.(?:output_text|refusal|output_audio|output_audio_transcript|content_part|reasoning_text|reasoning_summary_part|reasoning_summary_text|function_call_arguments|custom_tool_call_input|local_shell_call)\.(?:added|delta|done|annotation\.added)$/u;
const hostedExecutionEvent = /^response\.(mcp_call|mcp_list_tools|web_search_call|file_search_call|code_interpreter_call|image_generation_call|computer_call|shell_call|apply_patch_call|tool_search_call)(?:_arguments|_code)?\.(in_progress|executing|searching|interpreting|generating|partial_image|completed|failed|delta|done)$/u;
const notSubmitted = new Set(["not_started", "not_sent", "connecting", "prewarm_sent"]);
const dirtyResponseConnectionCodes = new Set(["WS_INVALID_EVENT", "WS_RESPONSE_ID_CONFLICT", "WS_UNKNOWN_RESPONSE_EVENT",
  "WS_INVALID_TERMINAL", "WS_INVALID_PREWARM_OUTPUT", "WS_RESPONSE_ID_LIMIT", "WS_INTERRUPT_SEND_ERROR",
  "WS_CANCEL_DRAIN_UNCONFIRMED", "NATIVE_WS_RESPONSE_MISMATCH",
  "SSE_INVALID_RESPONSE_EVENT", "NATIVE_WS_INVALID_EVENT", "NATIVE_WS_MISSING_TERMINAL",
  "NATIVE_WS_EVENT_LIMIT", "INVALID_RESPONSE_INDEX", "NATIVE_WS_REASONING_REPLAY_CONFLICT"]);
const retryableLocalAttemptStops = new Set(["FIRST_PROGRESS_TIMEOUT", "PROGRESS_IDLE_TIMEOUT", "UPSTREAM_IDLE_TIMEOUT",
  "ADAPTIVE_UPSTREAM_IDLE_TIMEOUT", "TOOL_INPUT_UPSTREAM_IDLE_TIMEOUT"]);
const boundedLocalAttemptStops = new Set(["ADAPTIVE_WAIT_LIMIT", "COMPACTION_CONTROL_TIMEOUT", "TOOL_PREPARATION_TIMEOUT",
  "TOOL_COMPLETION_TIMEOUT", "TOOL_BUFFER_LIMIT", "SSE_FRAME_LIMIT"]);

export function isDirtyModelConnectionFault(code) {
  return typeof code === "string" && dirtyResponseConnectionCodes.has(code.toUpperCase());
}

export function modelLocalAttemptStop(code) {
  if (retryableLocalAttemptStops.has(code) || isDirtyModelConnectionFault(code)) return "reconnect";
  return boundedLocalAttemptStops.has(code) ? "finish" : null;
}

export function requestMayRunExternalEffects(payload, { sourceDocument } = {}) {
  if (sourceDocument) {
    if (["store", "background"].some(key => sourceDocument.getNode([key])?.type === "true")) return true;
    for (let index = 0; ; index += 1) {
      const tool = sourceDocument.getNode(["tools", index]);
      if (!tool) return false;
      if (tool.type !== "object" || !sourceDocument.isString(sourceDocument.field(tool, "type"), "mcp")) continue;
      const approval = sourceDocument.field(tool, "require_approval");
      if (approval?.type === "object" && sourceDocument.field(approval, "never") != null
        || sourceDocument.isString(approval, "never")) return true;
    }
  }
  return payload?.store === true || payload?.background === true || Array.isArray(payload?.tools) && payload.tools.some(tool =>
    tool?.type === "mcp" && (tool.require_approval === "never"
      || tool.require_approval && typeof tool.require_approval === "object" && Object.hasOwn(tool.require_approval, "never")));
}

export function isClientExecutableModelToolItem(item) {
  return clientExecutableItemTypes.has(item?.type);
}

export function isExecutableModelToolItem(item) {
  return isClientExecutableModelToolItem(item) || hostedExecutionItemTypes.has(item?.type);
}

function hasUnknownOutputItemType(item) {
  return typeof item?.type === "string" && item.type.length > 0
    && !knownNonExecutableOutputItemTypes.has(item.type) && !isExecutableModelToolItem(item);
}

export function isReadOnlyModelToolProgress(event) {
  return hostedReadItemTypes.has(event?.item?.type) || hostedReadItemTypes.has(hostedExecutionEvent.exec(event?.type ?? "")?.[1]);
}

export function modelEventMayRunRemoteCall(event) {
  const remote = item => hostedExecutionItemTypes.has(item?.type) || hasUnknownOutputItemType(item);
  const adapter = hostedExecutionEvent.exec(event?.type ?? "");
  return Boolean(adapter && !hostedReadItemTypes.has(adapter[1])) || remote(event?.item)
    || Array.isArray(event?.response?.output) && event.response.output.some(remote);
}

export function modelEventCommitsClientOutput(event) {
  const type = event?.type;
  if (typeof type !== "string") return false;
  const hasPart = part => ["text", "refusal", "audio", "transcript"].some(key => typeof part?.[key] === "string" && part[key].length > 0);
  const hasMessageOutput = item => item?.type === "message" && Array.isArray(item.content) && item.content.some(hasPart);
  const hasOutput = item => genuineCompactionItem(item) || hasMessageOutput(item) || hasUnknownOutputItemType(item);
  if (/^response\.(?:output_text|refusal|output_audio|output_audio_transcript)\.(?:delta|done)$/u.test(type)) {
    return hasPart(event) || typeof event.delta === "string" && event.delta.length > 0;
  }
  if (["response.content_part.added", "response.content_part.done"].includes(type)) return hasPart(event.part);
  if (type === "response.output_item.added") return hasOutput(event.item);
  if (type === "response.output_item.done") return hasOutput(event.item)
    || isExecutableModelToolItem(event.item) && !["queued", "in_progress", "incomplete"].includes(event.item.status);
  if (!responseLifecycleEvents.has(type) || type.startsWith("response.interrupt.") || type.endsWith(".interrupted")) return false;
  return Array.isArray(event.response?.output) && event.response.output.some(item => hasMessageOutput(item) || hasUnknownOutputItemType(item)
    || type === "response.completed" && genuineCompactionItem(item)
    || type === "response.completed" && isExecutableModelToolItem(item) && !["queued", "in_progress", "incomplete"].includes(item.status));
}

export function modelResponseEffect(event, { control = false, compactionProgress = false, establishedResponseId } = {}) {
  if (!event || typeof event !== "object") return { hostedExecution: false, invalidFrame: true };
  const type = typeof event.type === "string" ? event.type : "";
  const output = event.response?.output;
  const hostedItem = item => (hostedExecutionItemTypes.has(item?.type) || hasUnknownOutputItemType(item)) && item.status !== "queued";
  const adapter = hostedExecutionEvent.exec(type);
  const hostedExecution = Boolean(adapter && !hostedReadItemTypes.has(adapter[1])
    && !/^response\.(?:mcp_call_arguments|code_interpreter_call_code)\./u.test(type)) || hostedItem(event.item)
    || Array.isArray(output) && output.some(hostedItem);
  const malformedOutput = event.response != null && (typeof event.response !== "object" || Array.isArray(event.response))
    || output !== undefined && output !== null && !Array.isArray(output)
    || ["output_index", "content_index"].some(key => event[key] !== undefined
      && (!Number.isSafeInteger(event[key]) || event[key] < 0 || event[key] > 65535));
  const recognized = control || compactionProgress || responseLifecycleEvents.has(type)
    || responseOutputEvent.test(type) || Boolean(adapter);
  const reservedFields = ["error", "item", "delta", "part", "content", "arguments", "tool_calls", "refusal"];
  const id = event.response_id ?? event.response?.id;
  const correlationCompatible = (id == null || typeof id === "string" && id.length > 0)
    && (establishedResponseId == null || id == null || id === establishedResponseId)
    && (event.response_id == null || event.response?.id == null || event.response_id === event.response.id);
  const opaqueControl = !recognized && !hostedExecution && !malformedOutput && /^[^.]+(?:\.[a-z0-9_]+)+$/u.test(type)
    && type.startsWith("response.") && type !== "response.compaction.compacting" && type !== "response.interrupt.failed"
    && correlationCompatible && (output == null || Array.isArray(output) && output.length === 0) && event.output == null
    && reservedFields.every(key => event[key] == null && event.response?.[key] == null);
  return { hostedExecution, opaqueControl,
    invalidFrame: !type || malformedOutput || type.startsWith("response.") && !recognized && !opaqueControl };
}

export function genuineCompactionItem(item) {
  return isCompactionResultItem(item) && typeof item.encrypted_content === "string" && /\S/u.test(item.encrypted_content);
}

export function isCompactionResultItem(item) {
  return item?.type === "compaction" || item?.type === "compaction_summary";
}

export function createCompactionResultCheck() {
  let responseId;
  let result;
  let invalid = false;
  return {
    observe(event) {
      if (typeof event?.type !== "string" || !event.type.startsWith("response.")) return;
      const id = event.response?.id ?? event.response_id;
      if (id !== undefined) {
        if (typeof id !== "string" || !id || responseId !== undefined && id !== responseId
          || event.response?.id !== undefined && event.response_id !== undefined && event.response.id !== event.response_id) invalid = true;
        else responseId = id;
      }
      if (event.type === "response.output_item.done" && isCompactionResultItem(event.item)) {
        if (result || !genuineCompactionItem(event.item)) invalid = true;
        else result = event.item;
      }
    },
    completed(event) {
      const response = event?.response;
      if (invalid || event?.type !== "response.completed" || response?.status !== "completed"
        || typeof response.id !== "string" || !response.id || responseId !== response.id || event.error || response.error) return false;
      const output = response.output;
      if (output !== undefined && !Array.isArray(output)) return false;
      const compacted = output?.filter(isCompactionResultItem) ?? [];
      if (compacted.length === 0) return Boolean(result);
      if (compacted.length !== 1 || !genuineCompactionItem(compacted[0])) return false;
      return !result || compacted[0].encrypted_content === result.encrypted_content
        && (compacted[0].id === undefined || result.id === undefined || compacted[0].id === result.id);
    },
  };
}

export function evaluateStopOrReconciliationBoundary({
  completed = false,
  existingProtection = false,
  visibleOutput = false,
  executableToolDelivered = false,
  hostedExecution = false,
  possibleExternalEffects = false,
  acceptance,
  transmission,
  unresolvedSubmission = false,
  cancelled = false,
  permanent = false,
  retryExhausted = false,
  retryable = false,
  discardConnection = false,
  requiresRealCompaction = false,
} = {}) {
  const mayHaveExecuted = acceptance !== false && acceptance !== "rejected" && acceptance !== "not_sent"
    && (acceptance === true || acceptance === "accepted" || !notSubmitted.has(transmission));
  const requiresReconciliation = !completed && (existingProtection || visibleOutput || executableToolDelivered
    || hostedExecution || unresolvedSubmission || possibleExternalEffects && mayHaveExecuted);
  const terminalPresentation = requiresRealCompaction ? "non_success" : "idle";
  if (requiresReconciliation) return { action: "reconcile", requiresReconciliation, canRetry: false, terminalPresentation };
  if (completed) return { action: "complete", requiresReconciliation, canRetry: false, terminalPresentation };
  if (cancelled || permanent || retryExhausted || !retryable) {
    return { action: cancelled ? "cancel" : "finish", requiresReconciliation, canRetry: false, terminalPresentation };
  }
  return { action: discardConnection ? "retry_clean_connection" : "retry", requiresReconciliation, canRetry: true, terminalPresentation };
}
