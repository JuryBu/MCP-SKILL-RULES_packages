import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { clientReasoningProjection, normalizeInputItemMetadataForComparison } from "./model-input-comparison.mjs";
import { allowsLocalToolHandoff, clientContinuationItem, continuationPrefixes, deliveredClientContinuationProof, digestList,
  isContinuationClock, matchesClientContinuationItem, sourceInputProof, steerFields, toolResultVerifier, validEnvelope } from "./source-input-proof.mjs";
import { evaluateStopOrReconciliationBoundary, requestMayRunExternalEffects } from "./model-stop-boundary.mjs";

export const PRESENTED_SAFETY_REPLAY = Symbol("presented-safety-replay");
export const CONSUMED_CONTINUATION = Symbol("consumed-continuation");
export const PRESENTED_TOOL_NOTICE = Symbol("presented-tool-notice");
export const UNCONFIRMED_TOOL_NOTICE = Symbol("unconfirmed-tool-notice");

const validReason = value => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(value);
const clone = value => JSON.parse(JSON.stringify(value));
const operationHash = key => crypto.createHash("sha256").update(key).digest("hex");
const toolChain = operationHash("client-tool-handoff:v1");
const validHash = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const maxContinuationTools = 1024;
const maxClientContinuationItems = 1024;
const maxSpentInputs = 128;
const continuationProof = entry => entry?.clientContinuation?.inputProof ?? entry?.continuation;
const itemListHash = hashes => operationHash(JSON.stringify(hashes));
const clientContinuationError = requestAccepted => Object.assign(new Error("MODEL_CLIENT_CONTINUATION_PROOF_INVALID"),
  { code: "MODEL_CLIENT_CONTINUATION_PROOF_INVALID", requestAccepted });

function combineSpentInputs(previous, additional) {
  const hashes = [...new Set([...(previous ?? []), ...(additional ?? [])])];
  if (hashes.length > maxSpentInputs) {
    throw Object.assign(new Error("MODEL_OPERATION_LEDGER_FULL"), { code: "MODEL_OPERATION_LEDGER_FULL" });
  }
  return hashes.length ? { spentInputs: hashes } : {};
}

function continuationDigest(witness) {
  return operationHash("client-continuation:v1\u0000" + JSON.stringify(witness,
    (_key, value) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value));
}

function withConsumedInput(previous, continuation) {
  const witness = previous?.clientContinuation;
  if (!witness) return combineSpentInputs(previous?.spentInputs);
  const completed = continuation?.inputComparison?.inputHash;
  if (!completed) throw clientContinuationError("unknown");
  return combineSpentInputs(previous.spentInputs, [continuationDigest(witness), witness.inputProof.inputComparison.inputHash,
    witness.rebuiltInput?.inputHash, witness.rebuiltInput?.clientHash, witness.responseHash,
    witness.toolCount ? toolChain : null, completed].filter(Boolean));
}

function validToolCheckpoint(checkpoint) {
  return checkpoint && validHash(checkpoint.modelHash)
    && (checkpoint.responseHash === null || validHash(checkpoint.responseHash))
    && Number.isSafeInteger(checkpoint.pendingCount) && checkpoint.pendingCount >= 0
    && Array.isArray(checkpoint.tools) && checkpoint.tools.length > 0 && checkpoint.tools.length <= maxContinuationTools
    && checkpoint.pendingCount <= checkpoint.tools.length
    && checkpoint.tools.every(tool => validHash(tool?.callIdHash) && validHash(tool.callHash)
      && ["function_call_output", "custom_tool_call_output"].includes(tool.outputType))
    && new Set(checkpoint.tools.map(tool => tool.callIdHash)).size === checkpoint.tools.length;
}

export function mergeRecoveredOperation(previous, incoming) {
  if (!previous) return incoming;
  if (previous.threadHash !== incoming.threadHash) throw new Error("MODEL_OPERATION_THREAD_MISMATCH");
  const spent = combineSpentInputs(previous.spentInputs, incoming.spentInputs);
  const consumed = (receipt, earlier) => Boolean((receipt.receiptOnly || receipt.clientContinuation)
    && earlier.clientContinuation && receipt.spentInputs?.includes(earlier.clientContinuation.inputProof.inputComparison.inputHash)
    && receipt.spentInputs.includes(continuationDigest(earlier.clientContinuation))
    && (earlier.spentInputs ?? []).every(hash => receipt.spentInputs.includes(hash)));
  const priorReceipt = consumed(previous, incoming);
  const nextReceipt = consumed(incoming, previous);
  const conflicting = priorReceipt === nextReceipt && (priorReceipt || previous.receiptOnly !== incoming.receiptOnly
    || !isDeepStrictEqual(previous.toolCheckpoint, incoming.toolCheckpoint)
    || !isDeepStrictEqual(previous.clientContinuation, incoming.clientContinuation)
    || !isDeepStrictEqual(previous.continuation, incoming.continuation));
  const { requiresReconciliation } = evaluateStopOrReconciliationBoundary({
    existingProtection: previous.requiresReconciliation === true || incoming.requiresReconciliation === true || conflicting,
  });
  const strongest = previous.requiresReconciliation ? previous : incoming.requiresReconciliation ? incoming
    : priorReceipt ? previous : incoming;
  const merged = { ...strongest, ...spent, updatedAt: Math.max(previous.updatedAt, incoming.updatedAt),
    acceptance: previous.acceptance === "accepted" ? "accepted" : incoming.acceptance };
  if (requiresReconciliation) {
    merged.requiresReconciliation = requiresReconciliation;
    delete merged.receiptOnly;
    delete merged.toolCheckpoint;
    delete merged.continuation;
    delete merged.clientContinuation;
    const proof = [previous.reconciliationProof, incoming.reconciliationProof, continuationProof(previous), continuationProof(incoming)]
      .filter(Boolean).sort((left, right) => right.tools.length - left.tools.length
        || right.completedTools.length - left.completedTools.length)[0];
    if (proof) merged.reconciliationProof = clone(proof);
  }
  return merged;
}

function itemHash(item, version = 2) {
  const comparable = normalizeInputItemMetadataForComparison(item, { version });
  return operationHash(JSON.stringify(comparable, (_key, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value));
}

function toolReceipt(item) {
  if (!["function_call", "custom_tool_call"].includes(item?.type)
    || typeof item.call_id !== "string" || !item.call_id || typeof item.name !== "string" || !item.name) return null;
  const content = item.type === "function_call" ? item.arguments : item.input;
  if (typeof content !== "string") return null;
  return { callIdHash: operationHash(item.call_id), callHash: itemHash({ type: item.type, call_id: item.call_id,
    name: item.name, content }), outputType: item.type === "function_call" ? "function_call_output" : "custom_tool_call_output" };
}

function continuationState(payload) {
  const source = sourceInputProof(payload);
  if (source) return source.continuationState();
  if (typeof payload?.model !== "string" || !payload.model || !Array.isArray(payload.input) || !payload.input.length) return null;
  const inputHashes = payload.input.map(item => itemHash(item, 1));
  const comparisonHashes = payload.input.map(item => itemHash(item));
  return { modelHash: operationHash(payload.model), inputTail: inputHashes.slice(-4),
    inputLength: inputHashes.length, inputHash: itemListHash(inputHashes),
    inputComparison: { version: 2, inputTail: comparisonHashes.slice(-4), inputLength: comparisonHashes.length,
      inputHash: itemListHash(comparisonHashes) },
    inputIsIncremental: typeof payload.previous_response_id === "string", tools: [], completedTools: [] };
}

function validContinuation(value) {
  return value && typeof value === "object" && !Array.isArray(value) && validHash(value.modelHash)
    && Array.isArray(value.inputTail) && value.inputTail.length > 0 && value.inputTail.length <= 4 && value.inputTail.every(validHash)
    && (value.inputHash === undefined && value.inputLength === undefined
      || validHash(value.inputHash) && Number.isSafeInteger(value.inputLength) && value.inputLength > 0)
    && (value.inputIsIncremental === undefined || typeof value.inputIsIncremental === "boolean")
    && (value.inputComparison === undefined || value.inputComparison?.version === 2
      && value.inputComparison.inputLength === value.inputLength && validHash(value.inputComparison.inputHash)
      && Array.isArray(value.inputComparison.inputTail) && value.inputComparison.inputTail.length === value.inputTail.length
      && value.inputComparison.inputTail.every(validHash))
    && (value.compaction === undefined || validCompaction(value.compaction, value.completedTools))
    && [value.tools, value.completedTools].every(receipts => Array.isArray(receipts) && receipts.length <= maxContinuationTools
      && receipts.every(receipt => receipt && validHash(receipt.callIdHash) && validHash(receipt.callHash)
        && ["function_call_output", "custom_tool_call_output"].includes(receipt.outputType)));
}

const retryReasoning = new WeakMap();

function clientReasoningHash(item) {
  return itemHash(clientReasoningProjection(item));
}

export function completedRetryHistory(input, earlier, output) {
  const inherited = retryReasoning.get(input);
  if (!earlier?.length) return inherited;
  if (!Array.isArray(input) || (inherited?.length ?? 0) + earlier.length > maxClientContinuationItems) return null;
  const retained = new Map();
  for (const item of earlier) {
    if (item?.type !== "reasoning" || !item.id || retained.has(item.id)
      || !clientContinuationItem(item, { delivered: true })) return null;
    retained.set(item.id, { position: input.length, hash: clientReasoningHash(item) });
  }
  for (const [index, item] of output.entries()) {
    const previous = retained.get(item?.id);
    if (!previous) continue;
    if (previous.repeatedAt !== undefined || item.type !== "reasoning" || !clientContinuationItem(item, { delivered: true })
      || previous.hash !== clientReasoningHash(item)) return null;
    previous.repeatedAt = input.length + index;
  }
  return [...(inherited ?? []), ...retained.values()];
}

export function bindRetryHistory(input, history) {
  if (history?.length && Array.isArray(input)) retryReasoning.set(input, history);
}

function publishedPrefix(input, hashes, originalLength) {
  let projected = false;
  for (let index = 0; index < originalLength; index++) {
    const item = input[index];
    if (item?.type !== "reasoning" || item.encrypted_content !== undefined || !clientContinuationItem(item, { delivered: true })) continue;
    hashes[index] = clientReasoningHash(item);
    projected = true;
  }
  const earlier = retryReasoning.get(input);
  if (!earlier) return projected ? { inputLength: hashes.length, inputHash: itemListHash(hashes) } : null;
  const repeated = new Set(earlier.map(item => item.repeatedAt).filter(Number.isSafeInteger));
  const digest = digestList();
  let offset = 0;
  for (let index = 0; index < hashes.length; index++) {
    while (earlier[offset]?.position === index) digest.add(earlier[offset++].hash);
    if (!repeated.has(index)) digest.add(hashes[index]);
  }
  if (offset !== earlier.length) return null;
  return { inputLength: hashes.length + earlier.length - repeated.size, inputHash: digest.close() };
}

function validPublishedPrefix(published, comparison) {
  return Number.isSafeInteger(published?.inputLength) && Object.keys(published).length === 2
    && published.inputLength >= comparison?.inputLength && published.inputLength <= comparison.inputLength + maxClientContinuationItems
    && validHash(published.inputHash);
}

function validClientContinuation(value) {
  return value?.version === 1 && validContinuation(value.inputProof) && value.inputProof.inputComparison !== undefined
    && (value.published === undefined || value.toolCount && validPublishedPrefix(value.published, value.rebuiltInput))
    && typeof value.inputProof.inputIsIncremental === "boolean" && value.inputProof.tools.length === 0
    && (value.inputProof.inputIsIncremental === true
      ? Number.isSafeInteger(value.rebuiltInput?.inputLength) && value.rebuiltInput.inputLength >= value.inputProof.inputLength
        && validHash(value.rebuiltInput.inputHash)
        && (value.rebuiltInput.clientHash === undefined || validHash(value.rebuiltInput.clientHash))
      : value.rebuiltInput === undefined)
    && Array.isArray(value.items) && value.items.length > 0 && value.items.length <= maxClientContinuationItems
    && value.items.every(item => validHash(item?.hash) && (item.idHash === null || validHash(item.idHash)))
    && (value.toolCount === undefined ? !value.items.some(item => item.tool !== undefined) && value.responseHash === undefined
      : Number.isSafeInteger(value.toolCount) && value.toolCount > 0 && validHash(value.responseHash)
        && value.items.filter(item => item.tool === true).length === value.toolCount
        && new Set(value.inputProof.completedTools.slice(-value.toolCount).map(tool => tool.callIdHash)).size === value.toolCount);
}

function createClientContinuation(inputProof, deliveredItems, fullInput, responseId) {
  const comparison = inputProof?.inputComparison;
  const tools = inputProof?.tools ?? [];
  if (!comparison || !Array.isArray(deliveredItems) || !deliveredItems.length || deliveredItems.length > maxClientContinuationItems
    || !(tools.length ? typeof responseId === "string" && responseId : deliveredItems.some(item => item?.type === "message"))) return null;
  let recorded = 0;
  const items = Array.from(deliveredItems, item => {
    if (!tools.length) return deliveredClientContinuationProof(item);
    const receipt = toolReceipt(item);
    if (!receipt) return clientContinuationItem(item, { delivered: true });
    if (!isDeepStrictEqual(receipt, tools[recorded++]) || typeof item.id !== "string" || !item.id
      || item.status !== undefined && item.status !== "completed") return null;
    return { tool: true, hash: itemHash(item), idHash: null };
  });
  if (items.some(item => !item) || recorded !== tools.length) return null;
  let rebuiltInput, published;
  if (inputProof.inputIsIncremental) {
    if (!Array.isArray(fullInput) || fullInput.length < comparison.inputLength) return null;
    const hashes = fullInput.map(item => itemHash(item));
    if (itemListHash(hashes.slice(-comparison.inputLength)) !== comparison.inputHash) return null;
    rebuiltInput = { inputLength: hashes.length, inputHash: itemListHash(hashes) };
    const originalLength = hashes.length - comparison.inputLength;
    let projected = false;
    for (let index = 0; index < originalLength; index++) {
      const item = fullInput[index];
      if (item?.type !== "reasoning" || item.status !== "completed") continue;
      const clientItem = { ...item };
      delete clientItem.status;
      hashes[index] = itemHash(clientItem);
      projected = true;
    }
    if (projected) rebuiltInput.clientHash = itemListHash(hashes);
    if (tools.length) published = publishedPrefix(fullInput, hashes, originalLength);
  }
  const witness = { version: 1, inputProof, items, ...(rebuiltInput ? { rebuiltInput } : {}) };
  if (tools.length) {
    if (published && published.inputHash !== rebuiltInput.inputHash && published.inputHash !== rebuiltInput.clientHash) {
      witness.published = published;
    }
    witness.toolCount = tools.length;
    witness.responseHash = operationHash("response:" + responseId);
    witness.inputProof = { ...inputProof, completedTools: [...inputProof.completedTools, ...tools], tools: [] };
  }
  return validClientContinuation(witness) ? witness : null;
}

function isUserSteer(message) {
  if (message?.type !== "message" || message.role !== "user" || !Array.isArray(message.content)
    || !validEnvelope(message, steerFields.message)) return false;
  let nonempty = false;
  for (const part of message.content) {
    if (part?.type === "input_text" && typeof part.text === "string"
      && validEnvelope(part, steerFields.text)) {
      nonempty ||= /\S/u.test(part.text);
    } else if (part?.type === "input_image" && typeof part.image_url === "string" && /\S/u.test(part.image_url)
      && (part.detail == null || steerFields.details.includes(part.detail))
      && validEnvelope(part, steerFields.image)) {
      nonempty = true;
    } else return false;
  }
  return nonempty;
}

function withoutUserSteer(input) {
  if (!Array.isArray(input)) return null;
  let start = input.length;
  while (start && isUserSteer(input[start - 1])) start--;
  return start < input.length ? input.slice(0, start) : null;
}

function interruptedToolContinuation(binding, entry, payload) {
  if (!binding || binding.entry !== entry || payload.previous_response_id != null) return null;
  const source = sourceInputProof(payload);
  if (source) return binding.verifiedSource === source && allowsLocalToolHandoff(payload) ? binding.witness : null;
  const input = withoutUserSteer(payload.input);
  if (!input) return null;
  const witness = binding.witness;
  return canContinue({ phase: "unresolved", clientContinuation: witness }, { ...payload, input })
    ? witness : null;
}

function toolOutputsMatch(witness, input, start) {
  if (input.length - start < witness.toolCount || input.length - start > witness.toolCount + 1) return false;
  const verifier = toolResultVerifier(witness);
  for (let index = start; index < input.length; index++) {
    const item = input[index];
    if (isContinuationClock(item)) {
      if (!verifier.accept({ clock: true })) return false;
    } else if (typeof item?.call_id !== "string" || !Object.hasOwn(item, "output")
      || !validEnvelope(item) || !verifier.accept({ outputReceipt: {
        type: item.type, callIdHash: operationHash(item.call_id), valid: typeof item.output === "string" || Array.isArray(item.output),
      } })) return false;
  }
  return verifier.complete();
}

function externalEffects(payload) {
  return sourceInputProof(payload)?.externalEffects || requestMayRunExternalEffects(payload);
}

function canContinue(entry, payload) {
  return !(entry?.clientContinuation?.toolCount && !allowsLocalToolHandoff(payload)) && matchesContinuation(entry, payload);
}

function matchesContinuation(entry, payload) {
  const source = sourceInputProof(payload);
  if (source) return source.canContinue(entry);
  const proof = continuationProof(entry);
  if (entry?.phase !== "unresolved" || entry.requiresReconciliation === true || !validContinuation(proof)
    || typeof payload?.model !== "string" || operationHash(payload.model) !== proof.modelHash || !Array.isArray(payload.input)) return false;
  if (entry.clientContinuation) {
    const witness = entry.clientContinuation;
    if (payload.previous_response_id != null) return false;
    return continuationPrefixes(witness).some(comparison => {
      const end = comparison.inputLength + witness.items.length;
      if (witness.toolCount ? !toolOutputsMatch(witness, payload.input, end) : payload.input.length !== end) return false;
      const prefixHash = itemListHash(payload.input.slice(0, comparison.inputLength).map(item => itemHash(item)));
      return (prefixHash === comparison.inputHash || prefixHash === comparison.clientHash)
        && witness.items.every((item, offset) => item.tool ? item.hash === itemHash(payload.input[comparison.inputLength + offset])
          : matchesClientContinuationItem(item, clientContinuationItem(payload.input[comparison.inputLength + offset])));
    });
  }
  const comparison = proof.inputComparison ?? proof;
  const hashes = payload.input.map(item => itemHash(item, proof.inputComparison ? 2 : 1));
  const receipts = payload.input.map(toolReceipt);
  for (let start = 0; start <= hashes.length - comparison.inputTail.length; start++) {
    if (!comparison.inputTail.every((hash, offset) => hashes[start + offset] === hash)) continue;
    const tailEnd = start + comparison.inputTail.length;
    if (comparison.inputHash !== undefined) {
      const inputStart = tailEnd - comparison.inputLength;
      if (inputStart < 0 || !proof.inputIsIncremental && inputStart !== 0
        || itemListHash(hashes.slice(inputStart, tailEnd)) !== comparison.inputHash) continue;
    }
    if (!proof.tools.length) {
      if (!comparison.inputHash) continue;
      const continuation = payload.input.slice(tailEnd);
      const textItem = item => item?.type === "message" && item.role === "assistant"
        && (item.status === undefined || item.status === "completed") && Array.isArray(item.content) && item.content.length > 0
        && item.content.every(part => part?.type === "output_text" && typeof part.text === "string")
        && item.content.some(part => part.text.length > 0);
      if (continuation.some(textItem) && continuation.every(item => textItem(item)
        || item?.type === "reasoning" && (item.status === undefined || item.status === "completed"))) return true;
      continue;
    }
    if (proof.tools.every(receipt => receipts.some((candidate, index) => index >= tailEnd
      && candidate?.callHash === receipt.callHash && candidate.callIdHash === receipt.callIdHash
      && payload.input.some((item, outputIndex) => outputIndex > index && item?.type === receipt.outputType
        && typeof item.call_id === "string" && operationHash(item.call_id) === receipt.callIdHash
        && Object.hasOwn(item, "output"))))) return true;
  }
  return false;
}

function includesToolResults(receipts, payload) {
  if (!Array.isArray(payload?.input)) return false;
  const incoming = payload.input.map(toolReceipt);
  return receipts.every(receipt => incoming.some((candidate, index) => candidate?.callHash === receipt.callHash
    && candidate.callIdHash === receipt.callIdHash && payload.input.some((item, outputIndex) => outputIndex > index
      && item?.type === receipt.outputType && typeof item.call_id === "string" && operationHash(item.call_id) === receipt.callIdHash
      && Object.hasOwn(item, "output"))));
}

function validCompaction(proof, tools) {
  return proof?.version === 1 && validHash(proof.hash) && Array.isArray(tools)
    && Number.isSafeInteger(proof.toolCount) && proof.toolCount >= 0 && proof.toolCount <= tools.length;
}

function compactionHash(input) {
  const source = sourceInputProof(input);
  if (source) return source.compactionHash;
  if (!Array.isArray(input)) return null;
  const digest = crypto.createHash("sha256");
  let count = 0;
  for (const item of input) {
    if (item?.type !== "compaction") continue;
    if (typeof item.encrypted_content !== "string" || !item.encrypted_content) return null;
    const encoded = JSON.stringify({ id: typeof item.id === "string" ? item.id : null,
      encrypted_content: item.encrypted_content });
    digest.update(`${Buffer.byteLength(encoded)}:`).update(encoded);
    count += 1;
  }
  return count ? digest.digest("hex") : null;
}

function checkpointAccepts(checkpoint, payload) {
  if (checkpoint.pendingCount !== undefined && !allowsLocalToolHandoff(payload)) return false;
  const source = sourceInputProof(payload);
  if (source) return source.checkpointAccepts(checkpoint);
  if (typeof payload?.model !== "string" || operationHash(payload.model) !== checkpoint.modelHash) return false;
  if (checkpoint.pendingCount !== undefined) {
    if (!checkpoint.pendingCount || !Array.isArray(payload.input) || externalEffects(payload)) return false;
    const witness = { inputProof: { completedTools: checkpoint.tools }, toolCount: checkpoint.pendingCount };
    if (payload.previous_response_id != null) return typeof payload.previous_response_id === "string"
      && operationHash("response:" + payload.previous_response_id) === checkpoint.responseHash
      && toolOutputsMatch(witness, payload.input, 0);
    const suffix = payload.input.length - checkpoint.pendingCount;
    return suffix > 0 && (toolOutputsMatch(witness, payload.input, suffix)
      || toolOutputsMatch(witness, payload.input, suffix - 1)) && includesToolResults(checkpoint.tools, payload);
  }
  if (typeof checkpoint.responseId === "string" && payload.previous_response_id === checkpoint.responseId) return true;
  if (includesToolResults(checkpoint.tools, payload)) return true;
  return validCompaction(checkpoint.compaction, checkpoint.tools)
    && compactionHash(payload.input) === checkpoint.compaction.hash
    && includesToolResults(checkpoint.tools.slice(checkpoint.compaction.toolCount), payload);
}

export function createModelOperationLedger({ state, onStateChange, onExpired, maxEntries = 2048,
  unresolvedTtlMs = 24 * 60 * 60 * 1000, unresolvedToolTtlMs = 7 * 24 * 60 * 60 * 1000, now = Date.now } = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 10000) {
    throw new RangeError("Invalid operation ledger capacity");
  }
  const effectiveUnresolvedTtlMs = Number.isFinite(unresolvedTtlMs) && unresolvedTtlMs > 0 ? unresolvedTtlMs : Infinity;
  const effectiveUnresolvedToolTtlMs = Number.isFinite(unresolvedToolTtlMs) && unresolvedToolTtlMs > 0 ? unresolvedToolTtlMs : Infinity;
  const realEpochFloorMs = 1_577_836_800_000;
  const customClock = now !== Date.now;
  const isClockComparable = (updatedAt, currentNow) => customClock || currentNow < realEpochFloorMs || updatedAt >= realEpochFloorMs;
  const entryExpired = (entry, currentNow) => {
    if (!entry || entry.phase !== "unresolved" || !Number.isSafeInteger(entry.updatedAt)) return false;
    if (!isClockComparable(entry.updatedAt, currentNow)) return false;
    const hasTools = Boolean(entry.continuation?.tools?.length || entry.reconciliationProof?.tools?.length
      || entry.clientContinuation?.toolCount || entry.toolCheckpoint?.pendingCount > 0);
    const ttl = hasTools ? effectiveUnresolvedToolTtlMs : effectiveUnresolvedTtlMs;
    return Number.isFinite(ttl) && currentNow - entry.updatedAt > ttl;
  };
  const entries = new Map();
  const pending = hash => entries.has(hash) && !entries.get(hash).receiptOnly;
  const completed = new Map();
  const issuedToolIds = new Map();
  const checkpointFor = hash => entries.get(hash)?.toolCheckpoint ?? completed.get(hash);
  const reservations = new WeakMap();
  const interruptedToolInputs = new WeakMap();
  let dirtyFromReadPrune = false;
  const compactionTickets = new WeakMap();
  const requestGeneration = Symbol("model-operation-request-generation");
  const presentedSafetyNotices = new WeakMap();
  const presentedToolNotices = new WeakMap();
  const presentedPendingNotices = new WeakMap();
  const verifiedNoticeInputs = new WeakMap();
  const followsPendingNotice = (entry, payload, scope) => {
    const notice = presentedPendingNotices.get(entry?.[requestGeneration]);
    const proof = entry?.reconciliationProof;
    if (!notice || !entry.requiresReconciliation || !proof || typeof scope !== "string"
      || !scope.startsWith(notice.connectionId + ":") || payload?.previous_response_id !== notice.responseId
      || typeof payload.model !== "string" || operationHash(payload.model) !== proof.modelHash) return false;
    if (sourceInputProof(payload)) return verifiedNoticeInputs.get(payload) === notice;
    const input = withoutUserSteer(payload.input);
    return input !== null && toolOutputsMatch({ inputProof: { completedTools: proof.tools }, toolCount: proof.tools.length }, input, 0);
  };
  const confirmedNotice = Object.freeze({ presented: true });
  const matchingToolNotice = (entry, payload) => {
    if (!entry?.requiresReconciliation) return null;
    const notices = presentedToolNotices.get(entry?.[requestGeneration]);
    for (const notice of notices ?? []) {
      if (!notice.externalEffects && externalEffects(payload)) continue;
      if (matchesContinuation(notice, payload)) return notice.withoutNotice ?? confirmedNotice;
      if (typeof payload?.previous_response_id === "string" && Array.isArray(payload.input)
        && typeof payload.model === "string" && operationHash(payload.model) === notice.clientContinuation.inputProof.modelHash
        && operationHash("response:" + payload.previous_response_id) === notice.clientContinuation.responseHash
        && toolOutputsMatch(notice.clientContinuation, payload.input, 0)) return notice.incremental ?? confirmedNotice;
    }
    return null;
  };
  const snapshot = () => ({ schemaVersion: 1, entries: [...entries].map(([key, entry]) => [key, clone(entry)]) });
  const pruneExpired = (persist = false) => {
    const currentNow = now();
    const removed = [];
    for (const [key, entry] of entries) {
      if (entryExpired(entry, currentNow)) {
        removed.push([key, entry]);
        entries.delete(key);
      }
    }
    if (!removed.length) return 0;
    if (persist) {
      try { save(); } catch (error) {
        for (const [key, entry] of removed) entries.set(key, entry);
        throw error;
      }
    }
    try { onExpired?.(removed.map(([key, entry]) => ({ key, reason: "ttl_expired", updatedAt: entry.updatedAt,
      threadHash: entry.threadHash ?? null, requiresReconciliation: entry.requiresReconciliation === true }))); } catch {}
    return removed.length;
  };
  const readState = value => {
    if (!value || typeof value !== "object" || Array.isArray(value)
      || value.schemaVersion !== 1 || !Array.isArray(value.entries) || value.entries.length > maxEntries
      || Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024) {
      throw new Error("INVALID_MODEL_OPERATION_STATE");
    }
    const restored = new Map();
    for (const pair of value.entries) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new Error("INVALID_MODEL_OPERATION_STATE");
      const [key, entry] = pair;
      if (typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key) || restored.has(key)
        || !entry || !["unknown", "accepted"].includes(entry.acceptance)
        || !["submitting", "unresolved"].includes(entry.phase) || !validReason(entry.reason)
        || !Number.isSafeInteger(entry.updatedAt) || entry.updatedAt < 0
        || entry.threadHash !== undefined && !validHash(entry.threadHash)
        || entry.spentInputs !== undefined && (!Array.isArray(entry.spentInputs) || !entry.spentInputs.length
          || entry.spentInputs.length > maxSpentInputs || !entry.spentInputs.every(validHash))
        || entry.receiptOnly !== undefined && (entry.receiptOnly !== true || !entry.spentInputs
          || entry.phase !== "unresolved" || entry.continuation || entry.clientContinuation || entry.requiresReconciliation)
        || entry.toolCheckpoint !== undefined && (!entry.receiptOnly || !entry.spentInputs?.includes(toolChain)
          || !validToolCheckpoint(entry.toolCheckpoint))
        || entry.continuation !== undefined && !validContinuation(entry.continuation)
        || entry.clientContinuation !== undefined && (entry.phase !== "unresolved" || entry.continuation !== undefined
          || entry.requiresReconciliation === true || !validClientContinuation(entry.clientContinuation))
        || entry.requiresReconciliation !== undefined && entry.requiresReconciliation !== true
        || entry.reconciliationProof !== undefined
          && (entry.requiresReconciliation !== true || !validContinuation(entry.reconciliationProof))) {
        throw new Error("INVALID_MODEL_OPERATION_STATE");
      }
      const interruptedClaim = entry.phase === "submitting" && entry.spentInputs?.includes(toolChain);
      const { requiresReconciliation } = evaluateStopOrReconciliationBoundary({
        existingProtection: entry.requiresReconciliation === true, unresolvedSubmission: interruptedClaim === true });
      const normalized = { phase: "unresolved", acceptance: entry.acceptance,
        reason: entry.receiptOnly && entry.reason === "client_continuation_consumed" ? entry.reason : "previous_proxy_interrupted",
        updatedAt: entry.updatedAt,
        ...(entry.spentInputs ? { spentInputs: [...entry.spentInputs] } : {}),
        ...(entry.receiptOnly ? { receiptOnly: true } : {}),
        ...(entry.toolCheckpoint ? { toolCheckpoint: clone(entry.toolCheckpoint) } : {}),
        ...(entry.threadHash ? { threadHash: entry.threadHash } : {}),
        ...(requiresReconciliation ? { requiresReconciliation,
          ...(entry.reconciliationProof || entry.continuation
            ? { reconciliationProof: clone(entry.reconciliationProof ?? entry.continuation) } : {}) }
          : entry.clientContinuation ? { clientContinuation: clone(entry.clientContinuation) }
            : entry.continuation ? { continuation: clone(entry.continuation) } : {}) };
      restored.set(key, normalized);
    }
    const currentNow = now();
    const expired = [];
    for (const [key, entry] of restored) {
      if (entryExpired(entry, currentNow)) {
        expired.push({ key, reason: "ttl_expired_on_read", updatedAt: entry.updatedAt,
          threadHash: entry.threadHash ?? null, requiresReconciliation: entry.requiresReconciliation === true });
        restored.delete(key);
      }
    }
    if (expired.length) { dirtyFromReadPrune = true; try { onExpired?.(expired); } catch {} }
    return restored;
  };
  if (state !== undefined) {
    for (const [key, entry] of readState(state)) entries.set(key, entry);
  }
  const save = () => {
    try {
      const state = snapshot();
      if (Buffer.byteLength(JSON.stringify(state)) > 2 * 1024 * 1024) throw new Error("MODEL_OPERATION_STATE_TOO_LARGE");
      const result = onStateChange?.(state);
      if (result && typeof result.then === "function") throw new Error("Synchronous persistence is required");
      dirtyFromReadPrune = false;
    } catch (cause) {
      throw Object.assign(new Error("MODEL_OPERATION_STATE_PERSISTENCE_FAILED"), {
        code: "MODEL_OPERATION_STATE_PERSISTENCE_FAILED", cause,
      });
    }
  };
  return {
    get(key) {
      pruneExpired(false);
      const entry = entries.get(operationHash(key));
      return entry && !entry.receiptOnly ? clone(entry) : null;
    },
    canContinue(key, payload) {
      pruneExpired(false);
      return canContinue(entries.get(operationHash(key)), payload);
    },
    hasPresentedToolNotice(key, payload) {
      return matchingToolNotice(entries.get(operationHash(key)), payload) === confirmedNotice;
    },
    async prepareSource(key, payload, turnKey = null) {
      const source = sourceInputProof(payload);
      if (!source) return;
      const hash = operationHash(key);
      const entry = entries.get(hash);
      await source.prepare({ entry, checkpoint: checkpointFor(hash), entryValid: validContinuation(continuationProof(entry)) });
      const binding = interruptedToolInputs.get(payload);
      if (binding && binding.entry === entry && allowsLocalToolHandoff(payload) && await source.verifiesToolSteer(binding.witness)) {
        binding.verifiedSource = source;
      }
      const pendingNotice = presentedPendingNotices.get(entry?.[requestGeneration]);
      if (pendingNotice && entry.requiresReconciliation && entry.reconciliationProof
        && await source.followsPendingNotice(entry.reconciliationProof, pendingNotice.responseId)) {
        verifiedNoticeInputs.set(payload, pendingNotice);
      }
      for (const notice of presentedToolNotices.get(entry?.[requestGeneration]) ?? []) {
        await source.prepare({ entry: notice, entryValid: true });
      }
      if (turnKey && turnKey !== key) await source.prepare({ checkpoint: completed.get(operationHash(turnKey)) });
    },
    begin(key, payload, replayNoticeScope) {
      const currentNow = now();
      const hash = operationHash(key);
      const generation = {};
      const expiredRemoved = [];
      for (const [k, entry] of entries) {
        if (entryExpired(entry, currentNow)) {
          expiredRemoved.push([k, entry]);
          entries.delete(k);
        }
      }
      const rollbackExpired = () => {
        for (const [k, entry] of expiredRemoved) entries.set(k, entry);
      };
      const previous = entries.get(hash);
      try {
        const steered = interruptedToolContinuation(interruptedToolInputs.get(payload), previous, payload);
        if (previous && !previous.receiptOnly && !steered && !canContinue(previous, payload)) {
          const error = Object.assign(new Error("MODEL_OPERATION_REPLAY_BLOCKED"), { code: "MODEL_OPERATION_REPLAY_BLOCKED" });
          const notice = presentedSafetyNotices.get(previous[requestGeneration]);
          const priorToolNotice = matchingToolNotice(previous, payload);
          if (priorToolNotice === confirmedNotice || followsPendingNotice(previous, payload, replayNoticeScope)) {
            Object.defineProperty(error, PRESENTED_TOOL_NOTICE, { value: true });
          } else if (priorToolNotice) {
            Object.defineProperty(error, UNCONFIRMED_TOOL_NOTICE, { value: priorToolNotice });
          }
          if (notice && previous.phase === "unresolved" && previous.reason === notice.reason
            && notice.scope === replayNoticeScope) {
            Object.defineProperty(error, PRESENTED_SAFETY_REPLAY, { value: true });
          }
          throw error;
        }
        const checkpoint = checkpointFor(hash);
        if ((!previous || previous.receiptOnly) && checkpoint && !checkpointAccepts(checkpoint, payload)) {
          throw Object.assign(new Error("MODEL_OPERATION_REPLAY_BLOCKED"), { code: "MODEL_OPERATION_REPLAY_BLOCKED" });
        }
        if (!previous && entries.size >= maxEntries) throw Object.assign(new Error("MODEL_OPERATION_LEDGER_FULL"), { code: "MODEL_OPERATION_LEDGER_FULL" });
        const continuation = continuationState(payload);
        if (previous?.spentInputs && (!continuation || previous.spentInputs.includes(continuation.inputComparison.inputHash)
          || previous.receiptOnly && previous.spentInputs.includes(toolChain) && !previous.toolCheckpoint)) {
          throw Object.assign(new Error("MODEL_OPERATION_REPLAY_BLOCKED"), { code: "MODEL_OPERATION_REPLAY_BLOCKED",
            [CONSUMED_CONTINUATION]: Boolean(continuation && previous.receiptOnly) });
        }
        const previousProof = steered?.inputProof ?? continuationProof(previous);
        if (continuation && previousProof) {
          continuation.completedTools = [...previousProof.completedTools, ...previousProof.tools];
          if (previousProof.compaction) continuation.compaction = clone(previousProof.compaction);
          if (continuation.completedTools.length > maxContinuationTools) {
            throw Object.assign(new Error("MODEL_OPERATION_LEDGER_FULL"), { code: "MODEL_OPERATION_LEDGER_FULL" });
          }
        } else if (continuation && checkpoint) {
          continuation.completedTools = clone(checkpoint.tools);
          if (checkpoint.compaction) continuation.compaction = clone(checkpoint.compaction);
        }
        if (steered || previous?.clientContinuation?.toolCount || previous?.toolCheckpoint) reservations.set(generation, previous);
        entries.set(hash, { [requestGeneration]: generation, phase: "submitting", acceptance: "unknown", reason: "request_submitting", updatedAt: currentNow,
          ...withConsumedInput(steered ? { ...previous, clientContinuation: steered } : previous, continuation),
          threadHash: operationHash(key.split("\u0000")[0]), ...(continuation ? { continuation } : {}) });
        save();
      } catch (error) {
        if (previous) entries.set(hash, previous); else entries.delete(hash);
        rollbackExpired();
        throw error;
      }
      if (expiredRemoved.length) {
        try { onExpired?.(expiredRemoved.map(([k, entry]) => ({ key: k, reason: "ttl_expired", updatedAt: entry.updatedAt,
          threadHash: entry.threadHash ?? null, requiresReconciliation: entry.requiresReconciliation === true }))); } catch {}
      }
      const presentation = reason => {
        const entry = entries.get(hash);
        if (replayNoticeScope && entry?.[requestGeneration] === generation && entry.phase === "unresolved" && entry.reason === reason) {
          presentedSafetyNotices.set(generation, { reason, scope: replayNoticeScope });
        }
      };
      if (reservations.has(generation)) presentation.noteGenerationStarted = () => { generation.priorGenerationStarted = true; };
      presentation.pendingNotice = (connectionId, responseId) => {
        const entry = entries.get(hash);
        if (entry?.[requestGeneration] === generation && entry.requiresReconciliation && connectionId && responseId) {
          presentedPendingNotices.set(generation, { connectionId, responseId });
        }
      };
      presentation.interruptedTool = ({ items, fullInput, responseId }) => {
        const entry = entries.get(hash);
        if (entry?.[requestGeneration] !== generation || !entry.requiresReconciliation
          || !entry.reconciliationProof?.tools?.length) return null;
        const witness = createClientContinuation(entry.reconciliationProof, items, fullInput, responseId);
        if (!witness?.toolCount) return null;
        return payload => interruptedToolInputs.set(payload, { entry, witness });
      };
      presentation.toolNotice = ({ items, fullInput, responseId, requestEffects, noticeItem, nativeNotice }) => {
        const entry = entries.get(hash);
        if (entry?.[requestGeneration] !== generation || !entry.requiresReconciliation || !entry.reconciliationProof) return;
        const proof = entry.reconciliationProof;
        if (!proof.tools.length) return;
        const variants = noticeItem ? [items, [...items, noticeItem]] : [items];
        const notices = [];
        for (const output of variants) {
          const clientContinuation = createClientContinuation(proof, output, fullInput, responseId);
          if (!clientContinuation) continue;
          const notice = { phase: "unresolved", clientContinuation, externalEffects: requestEffects === true };
          if (nativeNotice) {
            notice.incremental = nativeNotice;
            if (output === items) notice.withoutNotice = { text: nativeNotice.text };
          }
          notices.push(notice);
        }
        if (notices.length) presentedToolNotices.set(generation, notices);
      };
      return presentation;
    },
    captureCompaction(turnKey, requestKey, payload) {
      if (typeof turnKey !== "string" || typeof requestKey !== "string"
        || turnKey.split("\u0000").slice(0, 2).join("\u0000") !== requestKey.split("\u0000").slice(0, 2).join("\u0000")) return null;
      const turnHash = operationHash(turnKey);
      const requestHash = operationHash(requestKey);
      const checkpoint = completed.get(turnHash);
      const request = entries.get(requestHash);
      const proposed = continuationState(payload);
      if (!checkpoint || !request || request.phase !== "submitting" || !proposed
        || request.continuation?.inputComparison?.inputHash !== proposed.inputComparison.inputHash
        || request.continuation.modelHash !== proposed.modelHash
        || turnHash !== requestHash && pending(turnHash) || !checkpointAccepts(checkpoint, payload)) return null;
      const ticket = Object.freeze({});
      compactionTickets.set(ticket, { turnHash, requestHash, checkpoint, request, generation: request[requestGeneration] });
      return ticket;
    },
    settleCompaction(ticket, requestKey, outcome, event) {
      const proof = ticket && compactionTickets.get(ticket);
      if (ticket) compactionTickets.delete(ticket);
      const requestHash = operationHash(requestKey);
      if (!proof || proof.requestHash !== requestHash
        || entries.get(requestHash)?.[requestGeneration] !== proof.generation) return false;
      const hash = outcome.kind === "completed" && event?.type === "response.completed"
        && event.response?.status === "completed" && !event.error && !event.response.error
        && Array.isArray(event.response.output) && !event.response.output.some(item => toolReceipt(item))
        ? compactionHash(event.response.output) : null;
      const authorized = proof && proof.requestHash === requestHash && entries.get(requestHash) === proof.request
        && completed.get(proof.turnHash) === proof.checkpoint
        && (proof.turnHash === requestHash || !pending(proof.turnHash)) && hash;
      this.settle(requestKey, outcome);
      if (!authorized || pending(proof.turnHash)) return false;
      const checkpoint = completed.get(proof.turnHash);
      if (!checkpoint || proof.turnHash !== requestHash && checkpoint !== proof.checkpoint) return false;
      completed.set(proof.turnHash, { ...checkpoint,
        compaction: { version: 1, hash, toolCount: checkpoint.tools.length } });
      return true;
    },
    recordTool(key, item) {
      const hash = operationHash(key);
      const previous = entries.get(hash);
      if (previous && item?.type === "local_shell_call") {
        if (!previous.requiresReconciliation) {
          const { requiresReconciliation } = evaluateStopOrReconciliationBoundary({ executableToolDelivered: true });
          entries.set(hash, { ...previous, requiresReconciliation, updatedAt: now() });
          try { save(); } catch (error) { entries.set(hash, previous); throw error; }
        }
        return false;
      }
      const receipt = toolReceipt(item);
      if (!previous?.continuation || !receipt) return false;
      const issued = issuedToolIds.get(hash) ?? new Set();
      if (issued.has(receipt.callIdHash) || previous.continuation.completedTools.some(value => value.callIdHash === receipt.callIdHash)
        || previous.continuation.tools.some(value => value.callIdHash === receipt.callIdHash)) {
        throw Object.assign(new Error("MODEL_TOOL_REPLAY_BLOCKED"), { code: "MODEL_TOOL_REPLAY_BLOCKED", httpStatus: 409 });
      }
      if (previous.continuation.tools.length >= maxContinuationTools
        || previous.continuation.compaction
          && previous.continuation.completedTools.length + previous.continuation.tools.length >= maxContinuationTools) {
        throw Object.assign(new Error("MODEL_OPERATION_LEDGER_FULL"), { code: "MODEL_OPERATION_LEDGER_FULL" });
      }
      entries.set(hash, { ...previous, continuation: { ...previous.continuation,
        tools: [...previous.continuation.tools, receipt] }, updatedAt: now() });
      try { save(); } catch (error) { entries.set(hash, previous); throw error; }
      issued.add(receipt.callIdHash);
      if (issued.size > maxContinuationTools) issued.delete(issued.values().next().value);
      issuedToolIds.delete(hash);
      issuedToolIds.set(hash, issued);
      if (issuedToolIds.size > maxEntries) issuedToolIds.delete(issuedToolIds.keys().next().value);
      return true;
    },
    settle(key, outcome) {
      const hash = operationHash(key);
      const acceptance = outcome.policy?.acceptance ?? "unknown";
      const currentEntry = entries.get(hash);
      const handoff = outcome.toolHandoff;
      const hasClientContinuation = outcome.clientContinuationItems !== undefined || handoff !== undefined;
      if (!currentEntry || currentEntry.receiptOnly || outcome.localRejection && currentEntry.phase !== "submitting"
        || currentEntry.clientContinuation && outcome.requiresReconciliation !== true) {
        if (hasClientContinuation) throw clientContinuationError(acceptance);
        return;
      }
      const hasRecordedTools = Boolean(outcome.deliveredExecutableToolDone || currentEntry?.continuation?.tools?.length);
      const reserved = reservations.get(currentEntry[requestGeneration]);
      if (reserved && currentEntry.phase === "submitting" && outcome.kind === "failed" && acceptance === "not_sent"
        && !hasRecordedTools && !hasClientContinuation && !outcome.requiresReconciliation && !currentEntry.requiresReconciliation
        && !outcome.userRequested && !outcome.cancelled && !outcome.localRejection
        && (outcome.policy?.category === undefined || outcome.policy.category === "temporary")) {
        if (currentEntry[requestGeneration].priorGenerationStarted) {
          return this.markUnresolvedReconciliation(key, { acceptance: "unknown", reason: "prior_generation_unresolved",
            boundary: evaluateStopOrReconciliationBoundary({ unresolvedSubmission: true }) });
        }
        entries.set(hash, reserved);
        try { save(); } catch (error) { entries.set(hash, currentEntry); throw error; }
        return;
      }
      let witness = null;
      if (handoff && currentEntry.phase === "submitting" && outcome.kind === "failed" && !currentEntry.requiresReconciliation
        && outcome.requiresReconciliation === true && currentEntry.continuation?.tools?.length && !outcome.localRejection
        && outcome.clientContinuationItems === undefined && ["accepted", "unknown"].includes(acceptance)
        && (outcome.policy?.category === undefined || ["temporary", "acceptance_unknown"].includes(outcome.policy.category))
        && outcome.policy?.terminalOutcome !== "failed_no_output") {
        try { witness = createClientContinuation(currentEntry.continuation, handoff.items, handoff.fullInput, handoff.responseId); }
        catch {}
      }
      if (hasClientContinuation && currentEntry.phase === "submitting" && outcome.kind === "failed"
        && !currentEntry.requiresReconciliation && !outcome.requiresReconciliation && !hasRecordedTools && !outcome.localRejection
        && ["accepted", "unknown"].includes(acceptance)
        && (outcome.policy?.category === undefined || ["temporary", "acceptance_unknown"].includes(outcome.policy.category))
        && outcome.policy?.terminalOutcome !== "failed_no_output") {
        try { witness = createClientContinuation(currentEntry.continuation, outcome.clientContinuationItems, outcome.clientContinuationInput); }
        catch {}
      }
      const replayableWithoutTool = (outcome.kind === "cancelled" && !hasRecordedTools) || outcome.policy?.retryable === true
        || (["temporary", "acceptance_unknown"].includes(outcome.policy?.category) && !hasRecordedTools);
      const { requiresReconciliation } = evaluateStopOrReconciliationBoundary({
        completed: outcome.kind === "completed" && !hasClientContinuation,
        existingProtection: currentEntry.requiresReconciliation === true || outcome.requiresReconciliation === true && !witness?.toolCount
          || hasClientContinuation && !witness,
      });
      if (!witness && !requiresReconciliation && (outcome.localRejection || outcome.kind === "completed" || ["rejected", "not_sent"].includes(acceptance)
        || outcome.policy?.terminalOutcome === "failed_no_output" || outcome.requiresReconciliation === false && !hasRecordedTools
        || replayableWithoutTool)) {
        const previous = entries.get(hash);
        const purged = [];
        const currentNow = now();
        if (previous.spentInputs) {
          let toolCheckpoint;
          if (previous.spentInputs.includes(toolChain) && previous.continuation) {
            const pending = outcome.kind === "completed" ? previous.continuation.tools : [];
            toolCheckpoint = { modelHash: previous.continuation.modelHash,
              tools: [...previous.continuation.completedTools, ...pending], pendingCount: pending.length,
              responseHash: typeof outcome.responseId === "string" && outcome.responseId ? operationHash("response:" + outcome.responseId) : null };
            if (!validToolCheckpoint(toolCheckpoint)) throw clientContinuationError(acceptance);
          }
          entries.set(hash, { phase: "unresolved", acceptance: "accepted", reason: "client_continuation_consumed",
            updatedAt: currentNow, threadHash: previous.threadHash, receiptOnly: true, spentInputs: previous.spentInputs,
            ...(toolCheckpoint ? { toolCheckpoint } : {}) });
        } else entries.delete(hash);
        for (const [otherKey, other] of entries) {
          if (entryExpired(other, currentNow)) {
            purged.push([otherKey, other]);
            entries.delete(otherKey);
          } else if (outcome.kind === "completed" && previous.threadHash && other.threadHash === previous.threadHash
            && other.phase === "unresolved" && other.requiresReconciliation !== true
            && !other.clientContinuation && !other.spentInputs
            && isClockComparable(other.updatedAt, currentNow)
            && !other.continuation?.tools?.length && !other.reconciliationProof?.tools?.length
            && currentNow - other.updatedAt > 60 * 60 * 1000) {
            purged.push([otherKey, other]);
            entries.delete(otherKey);
          }
        }
        try { save(); } catch (error) {
          entries.set(hash, previous);
          for (const [otherKey, other] of purged) entries.set(otherKey, other);
          error.requestAccepted = acceptance; throw error;
        }
        const tools = previous.continuation?.compaction
          ? [...previous.continuation.completedTools, ...previous.continuation.tools] : previous.continuation?.completedTools;
        if (outcome.kind === "completed" && tools?.length) {
          completed.delete(hash);
          completed.set(hash, { modelHash: previous.continuation.modelHash, tools: clone(tools),
            responseId: typeof outcome.responseId === "string" && outcome.responseId ? outcome.responseId : null,
            ...(previous.continuation.compaction ? { compaction: clone(previous.continuation.compaction) } : {}) });
          if (completed.size > maxEntries) completed.delete(completed.keys().next().value);
        }
        return;
      }
      const previous = entries.get(hash);
      const unresolved = { ...previous, phase: "unresolved", acceptance: acceptance === "accepted" ? "accepted" : "unknown",
        reason: validReason(outcome.policy?.reasonCode) ? outcome.policy.reasonCode : "upstream_acceptance_unresolved",
        updatedAt: now() };
      if (requiresReconciliation) {
        unresolved.requiresReconciliation = requiresReconciliation;
        const proof = previous.reconciliationProof ?? continuationProof(previous);
        if (proof) unresolved.reconciliationProof = clone(proof);
        delete unresolved.continuation;
        delete unresolved.clientContinuation;
      } else if (witness) {
        unresolved.clientContinuation = witness;
        delete unresolved.continuation;
      }
      entries.set(hash, unresolved);
      try { save(); } catch (error) {
        if (witness) {
          const { requiresReconciliation: uncommittedProof } = evaluateStopOrReconciliationBoundary({ unresolvedSubmission: true });
          delete unresolved.clientContinuation;
          unresolved.requiresReconciliation = uncommittedProof;
          unresolved.reconciliationProof = clone(previous.continuation ?? witness.inputProof);
        }
        error.requestAccepted = acceptance;
        throw error;
      }
      if (hasClientContinuation && !witness) throw clientContinuationError(acceptance);
    },
    markUnresolvedReconciliation(key, { acceptance = "accepted", reason = "drain_side_effect_observed", boundary } = {}) {
      if (typeof key !== "string" || !key || boundary?.requiresReconciliation !== true) return false;
      const hash = operationHash(key);
      const previous = entries.get(hash);
      const threadPart = key.split("\u0000")[0];
      const threadHash = previous?.threadHash ?? (threadPart ? operationHash(threadPart) : undefined);
      const proof = previous?.reconciliationProof ?? continuationProof(previous);
      const normalizedAcceptance = acceptance === "accepted" ? "accepted" : "unknown";
      const unresolved = {
        phase: "unresolved",
        ...combineSpentInputs(previous?.spentInputs),
        acceptance: normalizedAcceptance,
        reason: validReason(reason) ? reason : "drain_side_effect_observed",
        updatedAt: now(),
        requiresReconciliation: boundary.requiresReconciliation,
        ...(threadHash ? { threadHash } : {}),
        ...(proof ? { reconciliationProof: clone(proof) } : {}),
      };
      entries.set(hash, unresolved);
      try { save(); } catch (error) {
        if (previous) entries.set(hash, previous); else entries.delete(hash);
        error.requestAccepted = normalizedAcceptance;
        throw error;
      }
      return true;
    },
    exportThread(threadId) {
      if ([...entries.values()].some(entry => !entry.threadHash)) {
        throw Object.assign(new Error("MODEL_OPERATION_THREAD_UNBOUND"), { code: "MODEL_OPERATION_THREAD_UNBOUND" });
      }
      const threadHash = operationHash(threadId);
      return clone({ schemaVersion: 1, threadHash,
        entries: [...entries].filter(([_key, entry]) => entry.threadHash === threadHash) });
    },
    importThread(threadId, state) {
      const threadHash = operationHash(threadId);
      if (state?.threadHash !== threadHash) throw new Error("INVALID_MODEL_OPERATION_THREAD_STATE");
      const incoming = readState(state);
      if ([...incoming.values()].some(entry => entry.threadHash !== threadHash)
        || [...incoming].some(([key]) => entries.has(key) && entries.get(key).threadHash !== threadHash)) {
        throw new Error("INVALID_MODEL_OPERATION_THREAD_STATE");
      }
      const added = [...incoming.keys()].filter(key => !entries.has(key)).length;
      if (entries.size + added > maxEntries) {
        throw Object.assign(new Error("MODEL_OPERATION_LEDGER_FULL"), { code: "MODEL_OPERATION_LEDGER_FULL" });
      }
      const changes = new Map();
      for (const [key, entry] of incoming) {
        const previous = entries.get(key);
        const merged = mergeRecoveredOperation(previous, entry);
        changes.set(key, { previous, merged });
      }
      for (const [key, change] of changes) entries.set(key, change.merged);
      try { save(); } catch (error) {
        for (const [key, change] of changes) {
          if (change.previous) entries.set(key, change.previous);
          else entries.delete(key);
        }
        throw error;
      }
      return incoming.size;
    },
    pruneExpired(persist = false) { return pruneExpired(persist); },
    persistIfPruned() {
      if (!dirtyFromReadPrune || typeof onStateChange !== "function") return false;
      save();
      return true;
    },
    hasProtectedThread(threadId) {
      pruneExpired(false);
      if (typeof threadId !== "string" || !threadId) return false;
      const targetHash = operationHash(threadId);
      for (const entry of entries.values()) if (!entry.receiptOnly && entry.threadHash === targetHash) return true;
      return false;
    },
    snapshot() { pruneExpired(false); return clone(snapshot()); },
    status() {
      pruneExpired(false);
      let protectedOperations = 0;
      for (const entry of entries.values()) if (!entry.receiptOnly) protectedOperations++;
      return { protectedOperations, maxEntries, persistent: typeof onStateChange === "function" };
    },
  };
}
