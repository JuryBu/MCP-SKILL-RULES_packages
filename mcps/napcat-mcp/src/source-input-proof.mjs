import crypto from "node:crypto";
import { normalizeInputItemMetadataForComparison } from "./model-input-comparison.mjs";

const registered = new WeakMap();
const deliveredReasoning = new WeakMap();
const hashText = value => crypto.createHash("sha256").update(value).digest("hex");
const validHash = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const comparisonFields = ["type", "id", "status", "content", "metadata", "internal_chat_message_metadata_passthrough"];
const deliveredFields = {
  message: new Set([...comparisonFields, "role", "phase"]),
  reasoning: new Set([...comparisonFields, "summary", "encrypted_content"]),
};
const decoration = value => value == null || Array.isArray(value);

function canonicalItemHash(value) {
  return hashText(JSON.stringify(value, (_key, entry) => entry && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry));
}

export function clientContinuationItem(item, { delivered = false } = {}) {
  if (!item || (item.type !== "message" && item.type !== "reasoning")
    || item.status !== undefined && item.status !== "completed"
    || item.id != null && typeof item.id !== "string") return null;
  if (!Object.keys(item).every(field => deliveredFields[item.type].has(field))) return null;
  const comparable = normalizeInputItemMetadataForComparison(item);
  if (item.type === "message") {
    if (item.role !== "assistant" || !Array.isArray(item.content)
      || !item.content.every(part => part?.type === "output_text" && typeof part.text === "string"
        && Object.keys(part).every(field => ["type", "text", "annotations", "logprobs"].includes(field))
        && decoration(part.annotations) && decoration(part.logprobs))
      || !item.content.some(part => part.text.length > 0)) return null;
    comparable.content = item.content.map(({ annotations, logprobs, ...part }) => part);
    if (comparable.phase === null) delete comparable.phase;
  } else {
    if (item.encrypted_content != null && typeof item.encrypted_content !== "string") return null;
    if (item.summary !== undefined && (!Array.isArray(item.summary) || !item.summary.every(part =>
      part?.type === "summary_text" && typeof part.text === "string" && Object.keys(part).length === 2))) return null;
    if (item.content != null && (!Array.isArray(item.content) || !item.content.every(part =>
      (part?.type === "reasoning_text" || part?.type === "text") && typeof part.text === "string"
      && Object.keys(part).length === 2))) return null;
    if (comparable.encrypted_content === null) delete comparable.encrypted_content;
    if (delivered && item.content?.every(part => part.type === "text")) delete comparable.content;
  }
  delete comparable.id;
  delete comparable.status;
  return { hash: canonicalItemHash(comparable), idHash: typeof item.id === "string" ? hashText(JSON.stringify(item.id)) : null };
}

export function matchesClientContinuationItem(expected, candidate) {
  return candidate?.hash === expected.hash && (candidate.idHash === null || candidate.idHash === expected.idHash);
}

export function deliveredClientContinuationItem(item) {
  if (item?.type !== "reasoning") return null;
  const proof = clientContinuationItem(item, { delivered: true });
  if (!proof) return null;
  const token = Object.freeze({});
  deliveredReasoning.set(token, Object.freeze(proof));
  return token;
}

export function deliveredClientContinuationProof(item) {
  return deliveredReasoning.get(item) ?? (item?.type === "message" ? clientContinuationItem(item) : null);
}

export const resultFields = ["type", "call_id", "output", "id", "metadata", "internal_chat_message_metadata_passthrough"];
const decorations = ["metadata", "internal_chat_message_metadata_passthrough"];
export const steerFields = {
  message: ["type", "role", "content", "id", ...decorations],
  text: ["type", "text", ...decorations],
  image: ["type", "image_url", "detail", ...decorations],
  details: ["auto", "low", "high", "original"],
};

export function validEnvelope(item, fields = resultFields) {
  return item && Object.keys(item).every(field => fields.includes(field)) && (item.id === undefined || typeof item.id === "string")
    && decorations.every(field => item[field] == null
      || typeof item[field] === "object" && !Array.isArray(item[field]));
}

export function isContinuationClock(item) {
  if (item?.type !== "message" || item.role !== "developer" || !Array.isArray(item.content) || item.content.length !== 1
    || !validEnvelope(item, steerFields.message)) return false;
  const meta = item.internal_chat_message_metadata_passthrough?.content_item_metadata;
  if (meta !== undefined && (!Array.isArray(meta) || meta.length !== 1 || meta[0]?.provenance?.type !== "tool"
    || meta[0].provenance.namespace !== "clock")) return false;
  const part = item.content[0];
  return part?.type === "input_text" && Object.keys(part).length === 2 && typeof part.text === "string"
    && /^<current_time_reminder>(?:\r?\n)?It is \d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d UTC\.(?:\r?\n)?<\/current_time_reminder>$/u.test(part.text);
}

export function continuationPrefixes(witness) {
  const comparison = witness.rebuiltInput ?? witness.inputProof.inputComparison;
  return witness.published ? [comparison, witness.published] : [comparison];
}

export function toolResultVerifier(witness) {
  const receipts = witness.inputProof.completedTools.slice(-witness.toolCount);
  const expected = new Map(receipts.map(tool => [tool.callIdHash, tool.outputType]));
  let clock = false;
  return {
    accept(record) {
      if (record.clock && !clock) {
        clock = true;
        return true;
      }
      const result = record.outputReceipt;
      return Boolean(result?.valid && expected.get(result.callIdHash) === result.type && expected.delete(result.callIdHash));
    },
    complete() { return expected.size === 0; },
  };
}

function abortIfNeeded(signal) {
  if (signal?.aborted) throw signal.reason ?? Object.assign(new Error("Request aborted"), { code: "ABORT_ERR" });
}

export function digestList() {
  const hash = crypto.createHash("sha256").update("[");
  let count = 0;
  return {
    add(value) { if (count++) hash.update(","); hash.update(JSON.stringify(value)); },
    finish() { return hash.digest("hex"); },
    close() { hash.update("]"); return this.finish(); }
  };
}

export function sourceInputProof(payload) {
  return payload && typeof payload === "object" ? registered.get(payload) ?? null : null;
}

export function allowsLocalToolHandoff(payload) {
  const proof = sourceInputProof(payload);
  if (proof?.externalEffects || proof?.localDescriptor === null) return false;
  const request = proof?.localDescriptor ?? payload;
  const local = tool => ["function", "custom"].includes(tool?.type);
  const onlyLocal = tools => Array.isArray(tools) && tools.every(tool => local(tool)
    || tool?.type === "namespace" && Array.isArray(tool.tools) && tool.tools.every(local));
  return request?.store !== true && request?.background !== true && request?.conversation == null && request?.prompt == null
    && (request.tools === undefined || onlyLocal(request.tools))
    && (!Array.isArray(request.input) || request.input.every(item => item?.type !== "mcp_approval_response"
      && item?.type !== "item_reference" && (item?.type !== "additional_tools" || onlyLocal(item.tools))));
}

export async function createSourceInputProof({ model, previousResponseId, inputIsIncremental = typeof previousResponseId === "string",
  records, compactionHash = null, externalEffects = false, signal }) {
  if (typeof records !== "function") throw new TypeError("A repeatable input record iterator is required");
  const versionOne = digestList();
  const versionTwo = digestList();
  const tailOne = [];
  const tailTwo = [];
  let toolIndex;
  let length = 0;
  for await (const record of records()) {
    abortIfNeeded(signal);
    if (record.index !== length || !validHash(record.hashV1) || !validHash(record.hashV2)) {
      throw Object.assign(new Error("Invalid indexed input proof"), { code: "INVALID_SOURCE_INPUT_PROOF" });
    }
    versionOne.add(record.hashV1);
    versionTwo.add(record.hashV2);
    if (record.unresolvedEffects || record.additionalTools && toolIndex !== undefined) externalEffects = true;
    if (record.additionalTools) toolIndex = record.index;
    tailOne.push(record.hashV1);
    tailTwo.push(record.hashV2);
    if (tailOne.length > 4) tailOne.shift();
    if (tailTwo.length > 4) tailTwo.shift();
    length += 1;
  }
  const hashOne = versionOne.close();
  const hashTwo = versionTwo.close();
  const modelHash = typeof model === "string" ? hashText(model) : null;
  const continuation = typeof model === "string" && model && length ? { modelHash, inputTail: tailOne, inputLength: length, inputHash: hashOne,
    inputComparison: { version: 2, inputTail: tailTwo, inputLength: length, inputHash: hashTwo },
    inputIsIncremental, tools: [], completedTools: [] } : null;
  const preparedEntries = new WeakMap();
  const preparedCheckpoints = new WeakMap();

  async function inputHash(start, end, version) {
    const digest = digestList();
    let count = 0;
    for await (const record of records({ start, end })) {
      abortIfNeeded(signal);
      if (record.index < start) continue;
      if (record.index >= end) break;
      digest.add(version === 1 ? record.hashV1 : record.hashV2);
      count += 1;
    }
    return count === end - start ? digest.close() : null;
  }

  async function includesReceipts(receipts, start = 0) {
    if (!Array.isArray(receipts)) return false;
    if (!receipts.length) return true;
    const pending = new Map(receipts.map((receipt, index) => [index, { receipt, callIndex: null }]));
    for await (const record of records({ start })) {
      abortIfNeeded(signal);
      if (record.index < start) continue;
      for (const [index, match] of pending) {
        if (record.toolReceipt?.callHash === match.receipt.callHash
          && record.toolReceipt.callIdHash === match.receipt.callIdHash) match.callIndex ??= record.index;
        if (match.callIndex !== null && record.index > match.callIndex
          && record.outputReceipt?.type === match.receipt.outputType
          && record.outputReceipt.callIdHash === match.receipt.callIdHash && record.outputReceipt.hasOutput === true) pending.delete(index);
      }
      if (!pending.size) return true;
    }
    return false;
  }

  async function textContinuation(start) {
    let hasText = false;
    for await (const record of records({ start })) {
      abortIfNeeded(signal);
      if (record.index < start) continue;
      if (record.isAssistantText === true) hasText = true;
      else if (record.isReasoning !== true) return false;
    }
    return hasText;
  }

  async function checkSuffix(witness, start, requireSteer) {
    const verifier = witness.toolCount || requireSteer ? toolResultVerifier(witness) : null;
    let offset = 0;
    let sawSteer = false;
    for await (const record of records({ start, clientContinuation: witness.items.length > 0, userSteer: requireSteer })) {
      abortIfNeeded(signal);
      if (record.index !== start + offset) return false;
      const expected = witness.items[offset];
      if (expected) {
        if (expected.tool ? expected.hash !== record.hashV2
          : !matchesClientContinuationItem(expected, record.clientContinuation)) return false;
      } else if (requireSteer && record.userSteer === true) sawSteer = true;
      else if (sawSteer || !verifier?.accept(record)) return false;
      offset += 1;
    }
    return offset === length - start && (!requireSteer || sawSteer) && (!verifier || verifier.complete());
  }

  async function checkClientContinuation(witness, comparison, requireSteer = false) {
    const baseLength = comparison.inputLength + witness.items.length + (witness.toolCount ?? 0);
    if (inputIsIncremental || previousResponseId != null || (requireSteer ? length <= baseLength
      : length !== baseLength && !(witness.toolCount && length === baseLength + 1))) return false;
    const prefixHash = await inputHash(0, comparison.inputLength, 2);
    if (prefixHash !== comparison.inputHash && (!comparison.clientHash || prefixHash !== comparison.clientHash)) return false;
    return checkSuffix(witness, comparison.inputLength, requireSteer);
  }

  async function checkContinuation(entry, valid) {
    const witness = entry?.clientContinuation;
    const proof = witness?.inputProof ?? entry?.continuation;
    if (!valid || entry.phase !== "unresolved" || entry.requiresReconciliation === true
      || modelHash !== proof?.modelHash || !continuation) return false;
    if (witness) {
      for (const comparison of continuationPrefixes(witness)) {
        if (await checkClientContinuation(witness, comparison)) return true;
      }
      return false;
    }
    const comparison = proof.inputComparison ?? proof;
    const window = [];
    for await (const record of records()) {
      abortIfNeeded(signal);
      window.push(proof.inputComparison ? record.hashV2 : record.hashV1);
      if (window.length > comparison.inputTail.length) window.shift();
      if (window.length !== comparison.inputTail.length
        || !comparison.inputTail.every((hash, index) => hash === window[index])) continue;
      const tailEnd = record.index + 1;
      if (comparison.inputHash !== undefined) {
        const inputStart = tailEnd - comparison.inputLength;
        if (inputStart < 0 || !proof.inputIsIncremental && inputStart !== 0
          || await inputHash(inputStart, tailEnd, proof.inputComparison ? 2 : 1) !== comparison.inputHash) continue;
      }
      if (!proof.tools.length) {
        if (comparison.inputHash && await textContinuation(tailEnd)) return true;
      } else if (await includesReceipts(proof.tools, tailEnd)) return true;
    }
    return false;
  }

  async function checkCheckpoint(checkpoint) {
    if (modelHash !== checkpoint?.modelHash) return false;
    if (checkpoint.pendingCount !== undefined) {
      if (externalEffects || !checkpoint.pendingCount) return false;
      const delta = previousResponseId != null || inputIsIncremental;
      if (delta ? typeof previousResponseId !== "string" || hashText("response:" + previousResponseId) !== checkpoint.responseHash
        || length < checkpoint.pendingCount || length > checkpoint.pendingCount + 1
        : !await includesReceipts(checkpoint.tools)) return false;
      const start = Math.max(0, length - checkpoint.pendingCount - 1);
      const verifier = toolResultVerifier({ inputProof: { completedTools: checkpoint.tools }, toolCount: checkpoint.pendingCount });
      for await (const record of records({ start })) {
        abortIfNeeded(signal);
        if (record.index < start || !delta && record.index === start && !record.clock && !record.outputReceipt) continue;
        if (!verifier.accept(record)) return false;
      }
      return verifier.complete();
    }
    if (typeof checkpoint.responseId === "string" && previousResponseId === checkpoint.responseId) return true;
    if (await includesReceipts(checkpoint.tools)) return true;
    const compact = checkpoint.compaction;
    return compact?.version === 1 && validHash(compact.hash) && Number.isSafeInteger(compact.toolCount)
      && compact.toolCount >= 0 && compact.toolCount <= checkpoint.tools.length
      && compactionHash === compact.hash && await includesReceipts(checkpoint.tools.slice(compact.toolCount));
  }

  return {
    model, length, modelHash, inputHash: hashTwo, compactionHash, externalEffects, toolIndex,
    continuationState() { return continuation ? structuredClone(continuation) : null; },
    register(payload) {
      if (!payload || typeof payload !== "object") throw new TypeError("A source payload handle is required");
      registered.set(payload, this);
      if (payload.input && typeof payload.input === "object") registered.set(payload.input, this);
      return payload;
    },
    async prepare({ entry, checkpoint, entryValid = false }) {
      if (entry && !preparedEntries.has(entry)) preparedEntries.set(entry, await checkContinuation(entry, entryValid));
      if (checkpoint && !preparedCheckpoints.has(checkpoint)) preparedCheckpoints.set(checkpoint, await checkCheckpoint(checkpoint));
    },
    canContinue(entry) { return preparedEntries.get(entry) === true; },
    async verifiesToolSteer(witness) {
      if (!witness?.toolCount || !continuation || witness.inputProof.modelHash !== modelHash) return false;
      for (const comparison of continuationPrefixes(witness)) {
        if (await checkClientContinuation(witness, comparison, true)) return true;
      }
      return false;
    },
    async followsPendingNotice(proof, responseId) {
      if (!inputIsIncremental || !previousResponseId || previousResponseId !== responseId || proof?.modelHash !== modelHash) return false;
      return checkSuffix({ items: [], inputProof: { completedTools: proof.tools }, toolCount: proof.tools.length }, 0, true);
    },
    checkpointAccepts(checkpoint) { return preparedCheckpoints.get(checkpoint) === true; },
    async extendsClaim(previous) {
      const previousProof = previous?.sourceProof;
      const previousLength = previousProof?.length ?? previous?.hashes?.length;
      if (model !== previous?.model || !Number.isSafeInteger(previousLength) || length <= previousLength) return false;
      if (previousProof) {
        if (await inputHash(0, previousLength, 2) !== previousProof.inputHash) return false;
      } else {
        for await (const record of records({ end: previousLength })) {
          abortIfNeeded(signal);
          if (record.index >= previousLength) break;
          if (record.hashV2 !== previous.hashes[record.index]) return false;
        }
      }
      for await (const record of records({ start: previousLength })) {
        abortIfNeeded(signal);
        if (record.index >= previousLength && record.isUser === true) return true;
      }
      return false;
    },
    async isPrefixOfClaim(incoming) {
      if (incoming?.model !== model || !Array.isArray(incoming.hashes) || incoming.hashes.length <= length) return false;
      const digest = digestList();
      for (let index = 0; index < length; index += 1) digest.add(incoming.hashes[index]);
      return digest.close() === hashTwo && incoming.users.slice(length).some(Boolean);
    },
    claim() { return { sourceProof: this, model, hashes: { length } }; }
  };
}
