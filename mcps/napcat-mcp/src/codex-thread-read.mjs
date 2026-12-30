import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const THREAD_READ_BODY_BYTES = 8 * 1024;
export const THREAD_READ_RESULT_BYTES = 64 * 1024;
export const THREAD_READ_NATIVE_BYTES = 256 * 1024;
export const THREAD_READ_TIMEOUT_MS = 4000;
export const THREAD_LIST_TIMEOUT_MS = 8000;
const ITEM_LIMIT = 20;
const TEXT_LIMIT_BYTES = 8 * 1024;
const THREAD_STATUS = new Set(["notLoaded", "idle", "active", "systemError"]);
const TURN_STATUS = new Set(["completed", "interrupted", "failed", "inProgress"]);
const ACCOUNT_THREAD_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

export class ThreadReadError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const isObject = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/u.test(value);
const validCursor = value => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 4096 && !value.includes("\0");
const timestamp = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const scoped = (value, threadId) => isObject(value) && (value.threadId === undefined || value.threadId === threadId);
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
const responseCoverage = reasons => ({ partial: reasons.size !== 0, reasons: [...reasons] });

function uniqueScopedItems(values, identity) {
  const seen = new Set();
  for (const value of values) {
    const id = identity(value);
    if (!validId(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function numberOption(value, fallback, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new ThreadReadError(400, "invalid_thread_read_request");
  return value;
}

function keysAllowed(value, keys) {
  if (!isObject(value) || Object.keys(value).some(key => !keys.includes(key))) throw new ThreadReadError(400, "invalid_thread_read_request");
}

function page(result, size) {
  if (!isObject(result) || !Array.isArray(result.data) || result.data.length > size
    || !(result.nextCursor === null || validCursor(result.nextCursor))) throw new ThreadReadError(502, "native_read_unsupported");
  return result;
}

function limitText(value, limit) {
  if (typeof value !== "string") return { text: null, clipped: false };
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= limit) return { text: value, clipped: false };
  let stop = limit;
  while ((bytes[stop] & 0xc0) === 0x80) stop -= 1;
  return { text: bytes.subarray(0, stop).toString("utf8"), clipped: true };
}

function messageContent(item) {
  if (item.type === "agentMessage") return typeof item.text === "string" ? item.text : "";
  return (Array.isArray(item.content) ? item.content : [])
    .filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text).join("\n");
}

function safeReason(error) {
  if (error instanceof ThreadReadError) return error.code;
  if (error?.code === "APP_SERVER_RESPONSE_TOO_LARGE") return "native_reply_too_large";
  if (error?.code === "APP_SERVER_TIMEOUT") return "read_deadline";
  if (error?.code === "APP_SERVER_RPC_ERROR" && [-32600, -32601, -32602].includes(error?.details?.rpcError?.code)) {
    return "native_read_unsupported";
  }
  return "native_read_unavailable";
}

export function accountReadMonitorFor(proxy) {
  return proxy.accountReadMonitor ??= createAccountReadMonitor();
}

export function createAccountReadMonitor() {
  const loginMethods = new Set(["account/login/start", "accountSession/add", "accountSession/switch", "account/gatewayOAuth/login"]);
  const changes = new Set([...loginMethods, "account/login/cancel", "account/logout", "account/updated",
    "account/login/completed", "account/gatewayOAuth/cancel", "account/gatewayOAuth/changed",
    "account/bedrock/setup", "account/gcp/setup", "account/read", "getAuthStatus"]);
  const starts = new Map();
  const cancels = new WeakMap();
  const logins = new Map();
  const refreshes = new Map();
  const uncertain = new Set();
  let revision = Object.freeze({});
  function bump() { revision = Object.freeze({}); }
  function domain(method) { return method.startsWith("account/gatewayOAuth/") ? "gateway:" : "account:"; }
  function loginKey(method, id) {
    if (typeof id !== "string" || !id || id.length > 512) return null;
    return domain(method) + createHash("sha256").update(id).digest("hex");
  }
  function finish(key) {
    if (!key) return;
    logins.delete(key);
    for (const start of starts.values()) {
      if (start.early.size < 16) start.early.add(key);
    }
  }
  return {
    capture: () => null,
    invalidate() {},
    rememberCancel(tracking, loginId) {
      if (isObject(tracking)) cancels.set(tracking, loginKey("account/login/cancel", loginId));
    },
    forwarded(client, _epoch, method, _threadId, tracking) {
      if (!changes.has(method)) return;
      bump();
      if (loginMethods.has(method) && tracking) starts.set(tracking, { client, early: new Set() });
      if (method === "account/gatewayOAuth/cancel" && isObject(tracking)
        && !uncertain.has("gateway:") && ![...starts.keys()].some(entry => entry.method === "account/gatewayOAuth/login")) {
        const known = [...logins.keys()].filter(key => key.startsWith("gateway:"));
        if (known.length === 1) cancels.set(tracking, { key: known[0], generation: logins.get(known[0]) });
      }
    },
    reply(_client, _epoch, tracking, message) {
      const method = tracking?.method;
      if (!changes.has(method)) return;
      bump();
      const start = starts.get(tracking);
      starts.delete(tracking);
      if (message?.error) return;
      const result = message?.result;
      if (method === "account/login/cancel" && result?.status === "canceled") finish(cancels.get(tracking));
      if (method === "account/logout" && isObject(result)) uncertain.delete("account:");
      if (method === "account/gatewayOAuth/cancel" && isObject(result) && !Object.keys(result).length) {
        const original = cancels.get(tracking);
        if (original && logins.get(original.key) === original.generation) logins.delete(original.key);
        uncertain.delete("gateway:");
      }
      if (!loginMethods.has(method)) return;
      const gateway = method === "account/gatewayOAuth/login";
      if (gateway && result?.prompt === null
        || method === "account/login/start" && ["apiKey", "chatgptAuthTokens", "amazonBedrock"].includes(result?.type)
        || method === "accountSession/switch" && Array.isArray(result?.sessions) && result.login_id == null) return;
      const id = gateway ? result?.prompt?.loginId : method === "accountSession/switch" ? result?.login_id : result?.loginId;
      const key = loginKey(method, id);
      if (!key || logins.size >= 16) uncertain.add(domain(method));
      else if (!start?.early.has(key)) logins.set(key, Object.freeze({}));
    },
    notify(_client, _epoch, message) {
      const method = message?.method;
      if (!changes.has(method)) return;
      bump();
      if (method === "account/login/completed" && typeof message.params?.success === "boolean"
        || method === "account/gatewayOAuth/changed" && ["succeeded", "failed"].includes(message.params?.status)) {
        finish(loginKey(method, message.params.loginId));
      }
    },
    refreshRequested(client, id) {
      bump();
      if (!refreshes.has(client)) refreshes.set(client, new Set());
      const pending = refreshes.get(client);
      if (pending.size >= 16 || pending.has(id) || !(Number.isSafeInteger(id) || validId(id))) pending.add(null);
      else pending.add(id);
    },
    refreshReplied(client, id) {
      const pending = refreshes.get(client);
      if (id == null || !pending?.delete(id)) return;
      if (!pending.size) refreshes.delete(client);
      bump();
    },
    disconnected(client) {
      bump();
      refreshes.delete(client);
      for (const [tracking, start] of starts) if (start.client === client) starts.delete(tracking);
    },
    revision: () => revision,
    pending: client => uncertain.size > 0 || starts.size > 0 || logins.size > 0 || refreshes.size > 0
      || [...(client.desktopRequestIds?.values() ?? [])].some(entry => changes.has(entry.method)),
  };
}

function accountThreadQuery(threadId) {
  return { currentAccountOnly: true, useStateDbOnly: true, archived: false, modelProviders: [],
    includedThreadIds: [threadId], limit: 1, sortKey: "updated_at", sortDirection: "desc" };
}

function sameOpening(threadId, turn, entry) {
  const item = entry?.item;
  const first = turn.items[0];
  return scoped(entry, threadId) && entry.turnId === turn.id && scoped(item, threadId)
    && (item.turnId === undefined || item.turnId === turn.id)
    && item.type === "userMessage" && item.id === first.id
    && (item.clientId ?? null) === (first.clientId ?? null) && isDeepStrictEqual(item.content, first.content);
}

function summaryMessages(turn, openingText, reasons) {
  const [opening, answer] = turn.items;
  function preview(role, item, value) {
    const { text, clipped } = limitText(value, TEXT_LIMIT_BYTES);
    if (clipped) reasons.add("text_limited");
    return { role, text, started_at_ms: timestamp(item.startedAtMs), completed_at_ms: timestamp(item.completedAtMs),
      visibility: "visible", ...(clipped ? { truncated: true, original_bytes: Buffer.byteLength(value) } : {}) };
  }
  const messages = [preview("user", opening, openingText)];
  if (answer?.id.startsWith("msg_proxy_")) reasons.add("local_notice_omitted");
  else if (answer?.type === "agentMessage" && answer.phase === "final_answer"
    && (answer.status == null || answer.status === "completed") && answer.delivery == null
    && (answer.moderation == null || answer.moderation.moderated === false)
    && typeof answer.text === "string" && answer.text.trim()) {
    messages.push(preview("assistant", answer, answer.text));
  } else reasons.add("final_answer_unavailable");
  return messages;
}

async function readAccountSnapshot({ threadId, count, summary, read, ensureCurrent, registerResponseCheck }) {
  async function requireMembership() {
    const page = await read("thread/list", accountThreadQuery(threadId), 1);
    const row = page.data[0];
    if (page.nextCursor !== null || row?.id !== threadId || row.ephemeral !== false
      || !["vscode", "cli", "appServer"].includes(row.source) || row.archived === true
      || (row.threadSource != null && row.threadSource !== "user")
      || row.attachedToThreadId != null || row.parentThreadId != null || row.forkedFromId != null) {
      throw new ThreadReadError(403, "thread_read_not_allowed");
    }
  }
  await requireMembership();
  const pageParams = { threadId, limit: count, sortDirection: "desc", itemsView: "notLoaded" };
  const viewParams = summary ? { ...pageParams, itemsView: "summary", deferImages: true } : pageParams;
  const native = await read("thread/turns/list", viewParams, count);
  if (!scoped(native, threadId) || !uniqueScopedItems(native.data, turn => scoped(turn, threadId) ? turn.id : null)) {
    throw new ThreadReadError(502, "native_identity_mismatch");
  }
  const reasons = new Set();
  const checked = [];
  const result = { thread_id: threadId, turns: [] };
  if (!native.data.length) reasons.add("native_history_unconfirmed");
  if (summary) reasons.add("native_display_summary");
  let exhausted = false;
  for (const turn of native.data) {
    const status = TURN_STATUS.has(turn.status) ? turn.status : null;
    const shown = { turn_id: turn.id, started_at: timestamp(turn.startedAt), completed_at: timestamp(turn.completedAt),
      status, body_visibility: "unavailable", messages: [] };
    result.turns.push(shown);
    if (!summary || exhausted) continue;
    if (status !== "completed" || turn.error != null || turn.itemsView !== "summary" || !validId(native.itemsRevision)
      || (turn.rootTurnId != null && turn.rootTurnId !== turn.id) || !Array.isArray(turn.items)
      || turn.items.length < 1 || turn.items.length > 2 || turn.items[0]?.type !== "userMessage"
      || !uniqueScopedItems(turn.items, item => scoped(item, threadId)
        && (item.turnId === undefined || item.turnId === turn.id) ? item.id : null)) {
      reasons.add(status === "inProgress" ? "turn_in_progress" : "visibility_unavailable");
      continue;
    }
    const stamp = summary.stamp(threadId, turn.id);
    if (!stamp) { reasons.add("visibility_unavailable"); continue; }
    let first;
    try {
      first = await read("thread/items/list", { threadId, turnId: turn.id, sortDirection: "asc", limit: 1,
        deferImages: true, deferOutput: { commandExecution: true, mcpToolCall: true } }, 1);
    } catch (error) {
      if (safeReason(error) !== "native_reply_too_large") throw error;
      reasons.add("native_reply_too_large");
      reasons.add("visibility_unavailable");
      continue;
    }
    if (!scoped(first, threadId) || !sameOpening(threadId, turn, first.data[0])) {
      reasons.add("visibility_unavailable");
      continue;
    }
    const text = summary.projectOpening(threadId, turn.id, turn.items[0]);
    if (!text) { reasons.add("visibility_unavailable"); continue; }
    shown.messages = summaryMessages(turn, text, reasons);
    shown.body_visibility = "native_summary";
    if (jsonBytes(result) > THREAD_READ_RESULT_BYTES - 1024) {
      shown.messages = [];
      shown.body_visibility = "unavailable";
      reasons.add("result_limited");
      exhausted = true;
      continue;
    }
    checked.push({ shown, stamp, turn, text });
  }
  if (checked.length) {
    const final = await read("thread/turns/list", viewParams, count);
    if (!scoped(final, threadId) || final.itemsRevision !== native.itemsRevision || final.data.length !== native.data.length
      || final.data.some((row, index) => !scoped(row, threadId) || row.id !== native.data[index].id
        || row.itemsView !== "summary" || row.status !== native.data[index].status || row.completedAt !== native.data[index].completedAt
        || row.startedAt !== native.data[index].startedAt || row.rootTurnId !== native.data[index].rootTurnId
        || row.error != null && native.data[index].error == null || !isDeepStrictEqual(row.items, native.data[index].items))) {
      throw new ThreadReadError(503, "native_history_changed");
    }
  }
  await requireMembership();
  if (!summary && result.turns.length) reasons.add("visibility_unavailable");
  result.turns.reverse();
  function recheck() {
    ensureCurrent();
    for (const { shown, stamp, turn, text } of checked) {
      if (!shown.messages.length) continue;
      const current = summary.stamp(threadId, turn.id);
      if (!current || stamp.some((value, index) => value !== current[index])
        || summary.projectOpening(threadId, turn.id, turn.items[0]) !== text) {
        shown.messages = [];
        shown.body_visibility = "unavailable";
        reasons.add("visibility_unavailable");
      }
    }
    result.coverage = responseCoverage(reasons);
    if (jsonBytes(result) > THREAD_READ_RESULT_BYTES) throw new ThreadReadError(502, "result_limited");
  }
  recheck();
  registerResponseCheck?.(recheck);
  return result;
}

export function createCodexThreadReader({ selectConnection, isCurrent, readNative, projectItem,
  proveTurnCoverage = () => null, verifyCoveredItems, summary, now = performance.now.bind(performance) }) {
  if ([selectConnection, isCurrent, readNative, projectItem, proveTurnCoverage, now].some(method => typeof method !== "function")) throw new TypeError("thread reader dependencies missing");
  let occupied = false;
  return async function readThread(kind, input, access, { deadline = now() + (kind === "list" ? THREAD_LIST_TIMEOUT_MS : THREAD_READ_TIMEOUT_MS),
    signal, registerResponseCheck, view } = {}) {
    const list = kind === "list";
    if (!list && kind !== "snapshot") throw new ThreadReadError(404, "route_not_found");
    const scope = access?.threadIds;
    if (!(scope instanceof Set)) throw new ThreadReadError(403, "thread_read_not_allowed");
    keysAllowed(input, list ? ["limit", "cursor", "thread_id"] : ["thread_id", "last_rounds"]);
    const exact = list && input.thread_id !== undefined;
    const accountSnapshot = !list && access.snapshotScope === "current_account";
    const revision = accountSnapshot && summary?.revision?.();
    const count = numberOption(list ? input.limit : input.last_rounds, exact ? 1 : list ? 20 : 3, exact ? 1 : list ? 50 : 5);
    if (exact && input.cursor !== undefined) throw new ThreadReadError(400, "invalid_thread_read_request");
    if ((exact || accountSnapshot) && (!validId(input.thread_id) || !ACCOUNT_THREAD_ID.test(input.thread_id))) {
      throw new ThreadReadError(400, "invalid_thread_id");
    }
    if (list && input.cursor !== undefined && !validCursor(input.cursor)) throw new ThreadReadError(400, "invalid_thread_cursor");
    if (!list && !validId(input.thread_id)) throw new ThreadReadError(400, "invalid_thread_id");
    if (list ? access.list !== true || exact && access.listScope !== "current_account" && !scope.has(input.thread_id)
      : !accountSnapshot && !scope.has(input.thread_id)) throw new ThreadReadError(403, "thread_read_not_allowed");
    if (occupied) throw new ThreadReadError(429, "thread_read_busy");
    occupied = true;
    const reasons = new Set();
    const result = list ? { threads: [], next_cursor: null } : { thread_id: input.thread_id, turns: [] };
    let checkSnapshot;
    function ensureCurrent(connection) {
      if (signal?.aborted) throw signal.reason instanceof ThreadReadError ? signal.reason : new ThreadReadError(499, "read_cancelled");
      if (!isCurrent(connection)) throw new ThreadReadError(503, "native_connection_changed");
      if (accountSnapshot && (!revision || summary.revision() !== revision || summary.isBound(connection.client) !== true)) {
        throw new ThreadReadError(403, "thread_read_not_allowed");
      }
    }
    function turnCoverage(connection, threadId, turn) {
      try {
        const proof = proveTurnCoverage(connection, threadId, turn);
        return isObject(proof) && Object.isFrozen(proof) ? proof : null;
      } catch { return null; }
    }
    async function read(connection, method, params, limit) {
      ensureCurrent(connection);
      const budget = Math.floor(deadline - now());
      if (budget < 250) throw new ThreadReadError(504, "read_deadline");
      const reply = await readNative(connection, method, params, { mutating: false, timeoutMs: budget, maxReplyBytes: THREAD_READ_NATIVE_BYTES, signal });
      ensureCurrent(connection);
      return page(reply, limit);
    }
    try {
      const connection = selectConnection(accountSnapshot);
      if (!connection) throw new ThreadReadError(503, "native_connection_unavailable");
      if (accountSnapshot) {
        if (view === "native_summary" && !summary) throw new ThreadReadError(403, "thread_read_not_allowed");
        return await readAccountSnapshot({ threadId: input.thread_id, count, summary: view === "native_summary" ? summary : null,
          read: (...args) => read(connection, ...args), ensureCurrent: () => ensureCurrent(connection), registerResponseCheck });
      }
      if (list) {
        const accountDirectory = access.listScope === "current_account";
        const native = await read(connection, "thread/list", { limit: count, currentAccountOnly: true, useStateDbOnly: true,
          archived: false, sortKey: "updated_at", sortDirection: "desc", ...(accountDirectory ? { modelProviders: [] } : {}),
          ...(exact ? { includedThreadIds: [input.thread_id] } : {}),
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }) }, count);
        if (exact && (native.nextCursor !== null || native.data.some(row => row?.id !== input.thread_id))) {
          throw new ThreadReadError(502, "native_identity_mismatch");
        }
        if (input.cursor !== undefined && native.nextCursor === input.cursor) throw new ThreadReadError(502, "native_cursor_repeated");
        result.next_cursor = native.nextCursor;
        const seen = new Set();
        for (const row of native.data) {
          if (!isObject(row) || !validId(row.id) || seen.has(row.id)) { reasons.add("native_read_unsupported"); continue; }
          seen.add(row.id);
          if (!accountDirectory && !scope.has(row.id)) continue;
          const title = limitText(row.name, 512);
          if (title.clipped) reasons.add("text_limited");
          result.threads.push({ thread_id: row.id, title: title.text, project_id: validId(row.projectId) ? row.projectId : null,
            updated_at: timestamp(row.updatedAt), status: THREAD_STATUS.has(row.status?.type) ? row.status.type : null });
        }
      } else {
        const threadId = input.thread_id;
        const turns = await read(connection, "thread/turns/list", { threadId, limit: count, sortDirection: "desc", itemsView: "notLoaded" }, count);
        if (!scoped(turns, threadId)) throw new ThreadReadError(502, "native_identity_mismatch");
        if (!turns.data.length) reasons.add("native_history_unconfirmed");
        if (!uniqueScopedItems(turns.data, turn => scoped(turn, threadId) && turn.itemsView === "notLoaded"
          && Array.isArray(turn.items) && !turn.items.length ? turn.id : null)) {
          throw new ThreadReadError(502, "native_turn_shape_unavailable");
        }
        let resultExhausted = false;
        const coverageAtRead = new Map();
        result.turns = turns.data.map(turn => ({
          turn_id: turn.id, started_at: timestamp(turn.startedAt), completed_at: timestamp(turn.completedAt),
          status: TURN_STATUS.has(turn.status) ? turn.status : null, body_visibility: "unavailable", messages: [],
        }));
        for (const [index, turn] of turns.data.entries()) {
          const shown = result.turns[index];
          const { status } = shown;
          if (!status || status === "inProgress") reasons.add(status ? "turn_in_progress" : "native_turn_status_unknown");
          if (!status || status === "inProgress" || resultExhausted) continue;
          const proof = view === "native_summary" ? null : turnCoverage(connection, threadId, turn);
          if (!proof) {
            reasons.add("visibility_unavailable");
            continue;
          }
          try {
            const items = await read(connection, "thread/items/list", { threadId, turnId: turn.id, limit: ITEM_LIMIT, sortDirection: "desc",
              deferOutput: { commandExecution: true, mcpToolCall: true } }, ITEM_LIMIT);
            if (turnCoverage(connection, threadId, turn) !== proof) {
              reasons.add("visibility_unavailable");
              continue;
            }
            if (!scoped(items, threadId) || !uniqueScopedItems(items.data,
              entry => scoped(entry, threadId) && entry.turnId === turn.id ? entry.item?.id : null)) {
              throw new ThreadReadError(502, "native_identity_mismatch");
            }
            if (items.nextCursor !== null) {
              reasons.add("item_page_limited");
              reasons.add("visibility_unavailable");
              continue;
            }
            if (verifyCoveredItems && !verifyCoveredItems(proof, items.data)) {
              reasons.add("visibility_unavailable");
              continue;
            }
            const verifiedItems = [];
            let visibilityUnavailable = false;
            for (const entry of items.data) {
              const item = entry.item;
              if (item.type !== "userMessage" && item.type !== "agentMessage") continue;
              let projected;
              try { projected = projectItem(connection, threadId, turn.id, item, proof); } catch {}
              if (projected === null && !verifyCoveredItems) continue;
              if (projected?.id !== item.id || projected.type !== item.type) {
                reasons.add("visibility_unavailable");
                visibilityUnavailable = true;
                break;
              }
              verifiedItems.push({ entry, item, projected });
            }
            if (visibilityUnavailable) continue;
            for (const { entry, item, projected } of verifiedItems) {
              if (projected.type === "agentMessage" && /^msg_proxy_(?:root_)?[a-f0-9]{32}$/u.test(projected.id)) {
                reasons.add("local_notice_omitted");
                continue;
              }
              if (projected.type === "agentMessage" && projected.moderation?.moderated) {
                reasons.add("visibility_unavailable");
                continue;
              }
              if (projected.type === "agentMessage" && (item.phase !== "final_answer" || projected.phase !== "final_answer")) continue;
              const clipped = limitText(messageContent(projected), TEXT_LIMIT_BYTES);
              if (!clipped.text) continue;
              if (clipped.clipped) reasons.add("text_limited");
              shown.messages.push({ role: item.type === "userMessage" ? "user" : "assistant", text: clipped.text,
                started_at_ms: timestamp(entry.startedAtMs), completed_at_ms: timestamp(entry.completedAtMs), visibility: "visible" });
              if (jsonBytes({ ...result, coverage: responseCoverage(reasons) }) > THREAD_READ_RESULT_BYTES - 1024) {
                shown.messages.length = 0;
                reasons.add("result_limited");
                reasons.add("visibility_unavailable");
                resultExhausted = true;
                break;
              }
            }
            if (resultExhausted) continue;
            shown.messages.reverse();
            coverageAtRead.set(turn.id, { proof, turn });
          } catch (error) {
            const code = safeReason(error);
            if (["native_connection_changed", "read_cancelled"].includes(code)) throw error;
            reasons.add(code);
            if (code === "read_deadline") break;
          }
        }
        function checkCurrentTurnBodies() {
          ensureCurrent(connection);
          for (const shown of result.turns) {
            const evidence = coverageAtRead.get(shown.turn_id);
            if (!evidence) continue;
            if (turnCoverage(connection, threadId, evidence.turn) !== evidence.proof) {
              shown.messages.length = 0;
              shown.body_visibility = "unavailable";
              coverageAtRead.delete(shown.turn_id);
              reasons.add("visibility_unavailable");
            } else {
              shown.body_visibility = "verified";
            }
          }
        }
        checkCurrentTurnBodies();
        if (coverageAtRead.size) checkSnapshot = checkCurrentTurnBodies;
        result.turns.reverse();
      }
    } catch (error) {
      const reason = safeReason(error);
      if (reason === "read_deadline") throw new ThreadReadError(504, reason);
      if (accountSnapshot || exact) {
        if (error instanceof ThreadReadError) throw error;
        throw new ThreadReadError(502, reason);
      }
      if (!list) result.turns.length = 0;
      reasons.clear();
      reasons.add(safeReason(error));
    } finally {
      occupied = false;
    }
    const body = { ...result, coverage: responseCoverage(reasons) };
    if (jsonBytes(body) > THREAD_READ_RESULT_BYTES) {
      return { ...(list ? { threads: [], next_cursor: null } : { thread_id: input.thread_id, turns: [] }),
        coverage: { partial: true, reasons: ["result_limited"] } };
    }
    if (checkSnapshot && typeof registerResponseCheck === "function") registerResponseCheck(() => {
      checkSnapshot();
      body.coverage = responseCoverage(reasons);
    });
    return body;
  };
}

export function createLiveCodexThreadReader(proxy, projectVisibleHistoryItem, observation, summary) {
  if (typeof proxy?._liveReadyClients !== "function" || typeof proxy?._liveInjectRequest !== "function"
    || typeof projectVisibleHistoryItem !== "function") throw new TypeError("private thread read transport dependencies missing");
  function onlyDesktop(ready) {
    return ready.length === 1 && (proxy.clients === undefined
      || proxy.clients.size === 1 && proxy.clients.has(ready[0]));
  }
  return createCodexThreadReader({
    summary,
    selectConnection(accountSnapshot) {
      if (proxy.closed) return null;
      const ready = proxy._liveReadyClients();
      if (accountSnapshot && !onlyDesktop(ready)) return null;
      const client = ready[0];
      return client?.upstream ? { client, upstream: client.upstream, generation: client.metadataUpstreamGeneration,
        epoch: proxy.writerEpoch, accountSnapshot } : null;
    },
    isCurrent({ client, upstream, generation, epoch, accountSnapshot }) {
      const ready = proxy._liveReadyClients();
      return !proxy.closed && proxy.writerEpoch === epoch && client.upstream === upstream
        && client.metadataUpstreamGeneration === generation && ready.includes(client) && (!accountSnapshot || onlyDesktop(ready));
    },
    readNative(connection, method, params, options) {
      return proxy._liveInjectRequest(connection.client, method, params, options);
    },
    projectItem(connection, threadId, turnId, item, proof) {
      return projectVisibleHistoryItem({ client: connection.client, threadId, turnId, item,
        provenOrdinary: observation?.ownsInput(proof, item) === true });
    },
    proveTurnCoverage(connection, threadId, turn) {
      if (observation === null) return null;
      if (observation) return observation.coverage(connection.client, connection.epoch, threadId, turn);
      return proxy.readThreadVisibilityCoverage?.({ client: connection.client, threadId, turn });
    },
    ...(observation ? { verifyCoveredItems: observation.verifyItems } : {}),
  });
}
