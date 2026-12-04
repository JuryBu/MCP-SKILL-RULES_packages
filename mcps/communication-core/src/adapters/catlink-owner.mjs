import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { Agent, request } from "node:http";
import { resolve } from "node:path";
import { digest, identityKey, requireText } from "../contracts.mjs";
import { optionalSourceTitle, resolveAllowedAttachments } from "./napcat-owner.mjs";

const RECEIPT_LIMIT = 16_384;
const ADAPTER_PREFIX = "catlink-owner:";
const MAX_QUERY_TRACKED = 256;

export function catLinkOwnerAdapterId(bindingId) {
  return ADAPTER_PREFIX + digest(bindingId);
}

export function isCatLinkOwnerAdapterId(value) {
  return typeof value === "string" && /^catlink-owner:[a-f0-9]{64}$/u.test(value);
}

export function catLinkOwnerBridgePort(baseUrl) {
  if (typeof baseUrl !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/u.test(baseUrl)) {
    throw new TypeError("CatLink Bridge 必须使用本机回环地址和显式端口");
  }
  return Number(new URL(baseUrl).port || 80);
}

export function validateCatLinkOwnerToken(token) {
  if (typeof token !== "string" || token.length < 24 || token.length > 1024 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(token)) {
    throw new TypeError("CatLink Bridge 凭据无效");
  }
  return token;
}

export function safeCatLinkOwnerReceipt(receipt, messageId, deliveryId) {
  if (receipt?.provider !== "catlink_owner" || receipt.message_id !== messageId || receipt.delivery_id !== deliveryId
    || receipt.verified !== true || receipt.state_persisted !== true
    || typeof receipt.persisted_at !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(receipt.persisted_at)
    || !Number.isFinite(Date.parse(receipt.persisted_at))) return null;
  try {
    const receiptId = requireText(receipt.receipt_id, "catlink.receipt_id", 256);
    const routeKey = requireText(receipt.route_key, "catlink.route_key", 256);
    if (/[\u0000-\u001f\u007f]/u.test(receiptId + routeKey)) return null;
    return {
      provider: "catlink_owner", verified: true, state_persisted: true, message_id: messageId, delivery_id: deliveryId,
      receipt_id: receiptId, route_key: routeKey, persisted_at: new Date(receipt.persisted_at).toISOString(),
    };
  } catch {
    return null;
  }
}

function comparablePath(value) {
  const normalized = resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function hashAttachment(item, signal) {
  const handle = await open(item.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const [opened, current, currentPath] = await Promise.all([handle.stat(), lstat(item.filePath), realpath(item.filePath)]);
    if (!opened.isFile() || !current.isFile() || opened.dev !== current.dev || opened.ino !== current.ino
      || opened.size !== item.fileBytes || comparablePath(currentPath) !== comparablePath(item.filePath)) {
      throw new Error("attachment_changed");
    }
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
      bytes += chunk.length;
      if (bytes > item.fileBytes) throw new Error("attachment_changed");
      hash.update(chunk);
    }
    if (bytes !== item.fileBytes) throw new Error("attachment_changed");
    return {
      ref: "attachment-" + (item.index + 1), name: item.fileName, bytes, sha256: hash.digest("hex"), staged_path: item.filePath,
    };
  } finally {
    await handle.close();
  }
}

async function readBridgeResponse(response) {
  const status = response.statusCode;
  if (response.statusCode !== 200) {
    response.destroy();
    return { status, payload: null };
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > RECEIPT_LIMIT) {
      response.destroy();
      return { status, payload: null };
    }
    chunks.push(chunk);
  }
  let payload = null;
  try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
  return { status, payload };
}

export class CatLinkOwnerAdapter {
  #port;
  #bearerToken;
  #agent = new Agent({ keepAlive: false });
  #target;
  #routeKey;
  #titleReader;
  #attachmentLimits;
  #now;
  #queryAfter = new Map();
  #nextQueryAt = 0;
  #queryInFlight = false;

  constructor({ baseUrl, bearerToken, routeKey, target, readSourceTitle,
    allowedAttachmentRoots = [], maxAttachmentBytes = 50 * 1024 * 1024, maxAttachmentsPerMessage = 4, now = Date.now }) {
    this.#port = catLinkOwnerBridgePort(baseUrl);
    this.#bearerToken = validateCatLinkOwnerToken(bearerToken);
    this.#routeKey = requireText(routeKey, "catlink.route_key", 256);
    this.#target = target;
    this.#titleReader = readSourceTitle;
    this.#attachmentLimits = { allowedAttachmentRoots, maxAttachmentBytes, maxAttachmentsPerMessage };
    this.#now = now;
    this.submissionTracking = true;
  }

  #call(method, pathname, signal, payload) {
    const body = payload === undefined ? null : Buffer.from(JSON.stringify(payload), "utf8");
    return new Promise((resolveCall, rejectCall) => {
      const req = request({
        hostname: "127.0.0.1", port: this.#port, path: pathname, method, signal, agent: this.#agent,
        headers: {
          Authorization: "Bearer " + this.#bearerToken,
          Accept: "application/json",
          ...(body === null ? {} : { "Content-Type": "application/json", "Content-Length": body.length }),
        },
      }, response => { void readBridgeResponse(response).then(resolveCall, rejectCall); });
      req.once("error", rejectCall);
      req.end(body);
    });
  }

  #matches(input) {
    return input.target?.host === "qq" && ["private", "group"].includes(input.target.surface)
      && input.target.binding_id === this.#target.binding_id
      && input.target.binding_generation === this.#target.binding_generation
      && identityKey(input.target) === identityKey(this.#target)
      && input.delivery.target_key === identityKey(this.#target);
  }

  #outcome(input, outcome, code, receipt) {
    return {
      outcome, delivery_id: input.delivery.delivery_id, target_key: input.delivery.target_key,
      ...(code ? { error: { code } } : {}),
      evidence: { kind: receipt ? "receipt" : "transport", observed_at: new Date().toISOString(),
        ...(receipt ? { native_receipt: receipt } : {}) },
    };
  }

  #normalizeResponse(input, payload) {
    const receipt = payload?.status === "accepted" ? safeCatLinkOwnerReceipt({
      provider: "catlink_owner", route_key: this.#routeKey, verified: true, state_persisted: true,
      message_id: payload.message_id, delivery_id: payload.delivery_id,
      receipt_id: payload.receipt_id, persisted_at: payload.persisted_at,
    }, input.message.message_id, input.delivery.delivery_id) : null;
    return receipt
      ? this.#outcome(input, "accepted", null, receipt)
      : this.#outcome(input, "unknown", "catlink_receipt_unconfirmed");
  }

  async deliver(input) {
    if (!this.#matches(input)) return this.#outcome(input, "failed_before_send", "catlink_target_invalid");
    const envelope = input.message.envelope;
    let payload;
    try {
      input.signal?.throwIfAborted();
      const resolved = resolveAllowedAttachments(envelope.attachment_refs ?? [], this.#attachmentLimits);
      if (!resolved.ok) return this.#outcome(input, "failed_before_send", "catlink_attachment_unavailable");
      const attachments = [];
      for (const item of resolved.items) {
        input.signal?.throwIfAborted();
        attachments.push(await hashAttachment(item, input.signal));
      }
      const source = envelope.caller;
      const title = await optionalSourceTitle(this.#titleReader, input.message, input.signal, 1000) ?? source.host;
      payload = {
        version: 1, message_id: input.message.message_id, delivery_id: input.delivery.delivery_id, dedupe_key: envelope.dedupe_key,
        route_key: this.#routeKey, target_surface: input.target.surface,
        source: { machine_id: source.machine_id, host: source.host, surface: source.surface, conversation_id: source.conversation_id, title },
        text: envelope.text, formatted_summary: (title + "\n" + envelope.text).slice(0, 4096),
        created_at: input.message.created_at, expires_at: envelope.expires_at, attachments,
      };
      input.signal?.throwIfAborted();
    } catch {
      return this.#outcome(input, "failed_before_send", "catlink_attachment_unavailable");
    }
    try {
      await input.onRequestStarted?.();
      const response = await this.#call("POST", "/internal/owner-outbound", input.signal, payload);
      if ([400, 401, 422].includes(response.status)) {
        return this.#outcome(input, "failed_before_send", "catlink_bridge_rejected");
      }
      return this.#normalizeResponse(input, response.payload);
    } catch {
      return this.#outcome(input, "unknown", "catlink_receipt_unconfirmed");
    }
  }

  async query(input) {
    if (!this.#matches(input)) return this.#outcome(input, "unknown", "catlink_target_invalid");
    const id = input.delivery.delivery_id;
    const now = this.#now();
    const previous = this.#queryAfter.get(id);
    if (this.#queryInFlight || now < this.#nextQueryAt || now < (previous?.at ?? 0)) {
      return this.#outcome(input, "unknown", "catlink_receipt_unconfirmed");
    }
    const attempts = (previous?.attempts ?? 0) + 1;
    this.#queryAfter.delete(id);
    this.#queryAfter.set(id, { attempts, at: now + Math.min(60000, 1000 * (2 ** Math.min(6, attempts - 1))) });
    if (this.#queryAfter.size > MAX_QUERY_TRACKED) this.#queryAfter.delete(this.#queryAfter.keys().next().value);
    this.#nextQueryAt = now + 500;
    this.#queryInFlight = true;
    try {
      const { payload } = await this.#call("GET", "/internal/owner-outbound/" + encodeURIComponent(id), input.signal);
      const result = this.#normalizeResponse(input, payload);
      if (result.outcome === "accepted") this.#queryAfter.delete(id);
      return result;
    } catch {
      return this.#outcome(input, "unknown", "catlink_receipt_unconfirmed");
    } finally {
      this.#queryInFlight = false;
    }
  }

  close() {
    this.#agent.destroy();
    this.#queryAfter.clear();
  }
}
