import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { withLinkedAbortSignal } from "../abort-signal.mjs";
import { CoreError } from "../contracts.mjs";

const execFileAsync = promisify(execFile);

const SUPPORTED_EVENTS = Object.freeze([
  "issues",
  "issue_comments",
  "pulls",
  "releases",
  "workflow_runs",
]);
const DEFAULT_EVENTS = Object.freeze(["issues", "issue_comments"]);
const ALLOWED_SOURCE_KEYS = Object.freeze(["repo", "events", "auth_profile", "per_page", "state"]);
const ALLOWED_STATES = Object.freeze(["open", "closed", "all"]);
const FORBIDDEN_SECRET_KEY_RE = /^(?:.*(?:token|authorization|secret|password|passwd|api[_-]?key|credential|bearer|pat).*)$/i;
const RAW_TOKEN_VALUE_RE = /^(?:gh[pousr]_|github_pat_|bearer\s+)/i;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const AUTH_PROFILE_RE = /^[A-Za-z0-9._:-]{1,64}$/;

const MIN_POLL_INTERVAL_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 90_000;
const DEFAULT_PER_PAGE = 20;
const MAX_PER_PAGE = 50;
const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_GH_TOKEN_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_REDIRECTS = 3;
const MAX_SUMMARY_CHARS = 1200;
const MAX_SEEN_IDS = 200;
const MAX_BODY_SIGS = 200;
const MAX_ERROR_BODY_BYTES = 4096;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isLoopbackHost(hostname) {
  const normalized = String(hostname || "").toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
}

function assertAllowedUrl(urlObj, allowLoopbackHttp) {
  if (urlObj.protocol === "https:") return;
  if (urlObj.protocol === "http:" && allowLoopbackHttp && isLoopbackHost(urlObj.hostname)) return;
  throw new CoreError("forbidden", "GitHub 请求目标必须使用 HTTPS 协议");
}

function sha256Short(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex").slice(0, 16);
}

function truncateText(value, maxChars = MAX_SUMMARY_CHARS) {
  const text = String(value ?? "").trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return Array.isArray(value) ? value.join(", ") : String(value);
    }
  }
  return null;
}

function parseBackoffMs(headers, nowMs) {
  let backoffMs = 0;

  const retryAfter = getHeader(headers, "retry-after");
  if (retryAfter !== null && retryAfter !== "") {
    const trimmed = String(retryAfter).trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      backoffMs = Math.max(backoffMs, Math.ceil(Number(trimmed) * 1000));
    } else {
      const parsedDate = Date.parse(trimmed);
      if (Number.isFinite(parsedDate)) {
        backoffMs = Math.max(backoffMs, Math.max(0, parsedDate - nowMs));
      }
    }
  }

  const remaining = getHeader(headers, "x-ratelimit-remaining");
  if (remaining !== null && String(remaining).trim() === "0") {
    const resetHeader = getHeader(headers, "x-ratelimit-reset");
    const resetSeconds = Number(resetHeader);
    if (Number.isFinite(resetSeconds) && resetSeconds > 0) {
      const deltaMs = Math.max(0, Math.ceil(resetSeconds * 1000 - nowMs));
      backoffMs = Math.max(backoffMs, deltaMs > 0 ? deltaMs : 1000);
    } else {
      backoffMs = Math.max(backoffMs, 60_000);
    }
  }

  return backoffMs;
}

function parseCursor(rawCursor) {
  let obj = rawCursor;
  if (typeof rawCursor === "string") {
    try {
      obj = JSON.parse(rawCursor);
    } catch {
      obj = {};
    }
  }
  if (!isPlainObject(obj)) obj = {};
  const seenIds = Array.isArray(obj.seen_ids) ? obj.seen_ids.filter(v => typeof v === "string") : [];
  const bodySigs = Array.isArray(obj.body_sigs) ? obj.body_sigs.filter(v => typeof v === "string") : [];
  return {
    seeded: obj.seeded === true,
    seen_ids: seenIds.slice(-MAX_SEEN_IDS),
    body_sigs: bodySigs.slice(-MAX_BODY_SIGS),
  };
}

function appendBounded(list, set, value, limit) {
  if (set.has(value)) return;
  set.add(value);
  list.push(value);
  while (list.length > limit) {
    const removed = list.shift();
    set.delete(removed);
  }
}

function replaceBoundedByPrefix(list, set, prefix, value, limit) {
  if (prefix) {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const existing = list[index];
      if (existing.startsWith(prefix) && existing !== value) {
        list.splice(index, 1);
        set.delete(existing);
      }
    }
  }
  appendBounded(list, set, value, limit);
}

function parsePollState(rawState) {
  let obj = rawState;
  if (typeof rawState === "string") {
    try {
      obj = JSON.parse(rawState);
    } catch {
      obj = {};
    }
  }
  if (!isPlainObject(obj)) obj = {};
  const etags = isPlainObject(obj.etags) ? { ...obj.etags } : {};
  const backoffUntil = Number.isFinite(obj.backoff_until) ? Math.max(0, Math.trunc(obj.backoff_until)) : 0;
  const lastPolledAt = Number.isFinite(obj.last_polled_at) ? Math.max(0, Math.trunc(obj.last_polled_at)) : 0;
  return {
    etags,
    backoff_until: backoffUntil,
    last_polled_at: lastPolledAt,
  };
}

async function cancelResponseBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // ignore body cancellation failures
  }
}

async function readResponseBytesBounded(response, maxBytes, abortController) {
  const contentLengthHeader = getHeader(response.headers, "content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== "") {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      abortController?.abort?.(new CoreError("response_too_large", `GitHub 响应体超过 ${maxBytes} 字节硬限`));
      await cancelResponseBody(response);
      throw new CoreError("response_too_large", `GitHub 响应体超过 ${maxBytes} 字节硬限`, {
        max_bytes: maxBytes,
        declared_bytes: declaredLength,
      });
    }
  }

  const body = response.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          abortController?.abort?.(new CoreError("response_too_large", `GitHub 响应体超过 ${maxBytes} 字节硬限`));
          await reader.cancel().catch(() => {});
          throw new CoreError("response_too_large", `GitHub 响应体超过 ${maxBytes} 字节硬限`, {
            max_bytes: maxBytes,
            received_bytes: totalBytes,
          });
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, totalBytes);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore lock release errors
      }
    }
  }

  if (body && typeof body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let totalBytes = 0;
    for await (const value of body) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        abortController?.abort?.(new CoreError("response_too_large", `GitHub 响应体超过 ${maxBytes} 字节硬限`));
        await cancelResponseBody(response);
        throw new CoreError("response_too_large", `GitHub 响应体超过 ${maxBytes} 字节硬限`, {
          max_bytes: maxBytes,
          received_bytes: totalBytes,
        });
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, totalBytes);
  }

  if (typeof response.arrayBuffer === "function") {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new CoreError("response_too_large", `GitHub 响应体超过 ${maxBytes} 字节硬限`, {
        max_bytes: maxBytes,
        received_bytes: ab.byteLength,
      });
    }
    return Buffer.from(ab);
  }

  if (typeof response.text === "function") {
    const txt = await response.text();
    const buf = Buffer.from(txt, "utf8");
    if (buf.byteLength > maxBytes) {
      throw new CoreError("response_too_large", `GitHub 响应体超过 ${maxBytes} 字节硬限`, {
        max_bytes: maxBytes,
        received_bytes: buf.byteLength,
      });
    }
    return buf;
  }

  return Buffer.alloc(0);
}

function buildEndpointPath(source, kind) {
  const [owner, name] = source.repo.split("/");
  const encodedRepo = `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const perPage = source.per_page;
  const state = source.state;

  switch (kind) {
    case "issues":
      return `/repos/${encodedRepo}/issues?state=${encodeURIComponent(state)}&sort=updated&direction=desc&per_page=${perPage}`;
    case "issue_comments":
      return `/repos/${encodedRepo}/issues/comments?sort=updated&direction=desc&per_page=${perPage}`;
    case "pulls":
      return `/repos/${encodedRepo}/pulls?state=${encodeURIComponent(state)}&sort=updated&direction=desc&per_page=${perPage}`;
    case "releases":
      return `/repos/${encodedRepo}/releases?per_page=${perPage}`;
    case "workflow_runs":
      return `/repos/${encodedRepo}/actions/runs?per_page=${perPage}`;
    default:
      throw new CoreError("invalid_input", `不支持的 GitHub 事件类型: ${kind}`);
  }
}

function extractItemsForKind(kind, data) {
  if (kind === "workflow_runs") {
    if (Array.isArray(data)) return data;
    if (isPlainObject(data) && Array.isArray(data.workflow_runs)) return data.workflow_runs;
    return [];
  }
  return Array.isArray(data) ? data : [];
}

function normalizeCandidate(source, kind, item) {
  if (!isPlainObject(item)) return null;
  const repo = source.repo;

  if (kind === "issues") {
    if (item.pull_request) return null;
    const number = Number(item.number);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    const title = String(item.title ?? "");
    const body = String(item.body ?? "");
    const author = String(item.user?.login || "unknown");
    const occurredAt = String(item.updated_at || item.created_at || "");
    const bodySig = `issue-body:${number}:${sha256Short(`${title}\n${body}`)}`;
    const externalEventId = `issue:${number}:${occurredAt}`;
    return {
      kind,
      number,
      externalEventId,
      bodySig,
      bodySigPrefix: `issue-body:${number}:`,
      occurredAt,
      buildEvent(hadPriorBodySig) {
        return {
          external_event_id: externalEventId,
          topic: "github.issues",
          title: truncateText(`#${number} ${title}`, 256),
          summary: truncateText(body || title, MAX_SUMMARY_CHARS),
          author,
          occurred_at: occurredAt,
          payload: {
            repo,
            kind: "issues",
            action: hadPriorBodySig ? "updated" : "opened",
            number,
            id: item.id ?? null,
            title,
            body: truncateText(body, MAX_SUMMARY_CHARS),
            url: String(item.html_url || ""),
            author,
            state: String(item.state || ""),
            conclusion: null,
            labels: Array.isArray(item.labels)
              ? item.labels.map(label => (typeof label === "string" ? label : String(label?.name || ""))).filter(Boolean)
              : [],
            comments: Number(item.comments || 0),
            body_sig: bodySig,
          },
        };
      },
    };
  }

  if (kind === "issue_comments") {
    const commentId = item.id;
    if (commentId === undefined || commentId === null) return null;
    const body = String(item.body ?? "");
    const author = String(item.user?.login || "unknown");
    const occurredAt = String(item.updated_at || item.created_at || "");
    const issueUrl = String(item.issue_url || "");
    const tail = issueUrl.split("/").pop() || "";
    const number = /^\d+$/.test(tail) ? Number(tail) : 0;
    const externalEventId = `comment:${commentId}:${occurredAt}`;
    return {
      kind,
      number,
      externalEventId,
      bodySig: null,
      bodySigPrefix: null,
      occurredAt,
      buildEvent() {
        return {
          external_event_id: externalEventId,
          topic: "github.issue_comments",
          title: number > 0 ? `Issue #${number} 新评论` : `评论 #${commentId}`,
          summary: truncateText(body, MAX_SUMMARY_CHARS),
          author,
          occurred_at: occurredAt,
          payload: {
            repo,
            kind: "issue_comments",
            number,
            comment_id: commentId,
            body: truncateText(body, MAX_SUMMARY_CHARS),
            url: String(item.html_url || ""),
            author,
            state: null,
            conclusion: null,
          },
        };
      },
    };
  }

  if (kind === "pulls") {
    const number = Number(item.number);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    const title = String(item.title ?? "");
    const body = String(item.body ?? "");
    const author = String(item.user?.login || "unknown");
    const occurredAt = String(item.updated_at || item.created_at || "");
    const state = String(item.state || "");
    const draft = Boolean(item.draft);
    const mergedAt = item.merged_at ? String(item.merged_at) : null;
    const headSha = item.head?.sha ? String(item.head.sha) : "";
    const bodySig = `pr-body:${number}:${sha256Short(`${title}\n${body}\n${state}\n${draft}\n${mergedAt || ""}\n${headSha}`)}`;
    const externalEventId = `pr:${number}:${occurredAt}`;
    return {
      kind,
      number,
      externalEventId,
      bodySig,
      bodySigPrefix: `pr-body:${number}:`,
      occurredAt,
      buildEvent(hadPriorBodySig) {
        return {
          external_event_id: externalEventId,
          topic: "github.pulls",
          title: truncateText(`PR #${number} ${title}`, 256),
          summary: truncateText(body || title, MAX_SUMMARY_CHARS),
          author,
          occurred_at: occurredAt,
          payload: {
            repo,
            kind: "pulls",
            action: mergedAt ? "merged" : (hadPriorBodySig ? "updated" : "opened"),
            number,
            id: item.id ?? null,
            title,
            body: truncateText(body, MAX_SUMMARY_CHARS),
            url: String(item.html_url || ""),
            author,
            state,
            draft,
            merged_at: mergedAt,
            head_sha: headSha || null,
            base_ref: item.base?.ref ? String(item.base.ref) : null,
            conclusion: mergedAt ? "merged" : null,
            body_sig: bodySig,
          },
        };
      },
    };
  }

  if (kind === "releases") {
    const releaseId = item.id;
    if (releaseId === undefined || releaseId === null) return null;
    const tagName = String(item.tag_name || "");
    const name = String(item.name || tagName || `Release #${releaseId}`);
    const body = String(item.body ?? "");
    const author = String(item.author?.login || "unknown");
    const occurredAt = String(item.published_at || item.created_at || "");
    const externalEventId = `release:${releaseId}:${occurredAt || tagName}`;
    return {
      kind,
      number: null,
      externalEventId,
      bodySig: null,
      bodySigPrefix: null,
      occurredAt,
      buildEvent() {
        return {
          external_event_id: externalEventId,
          topic: "github.releases",
          title: truncateText(name, 256),
          summary: truncateText(body || name, MAX_SUMMARY_CHARS),
          author,
          occurred_at: occurredAt,
          payload: {
            repo,
            kind: "releases",
            id: releaseId,
            number: null,
            tag_name: tagName,
            name,
            draft: Boolean(item.draft),
            prerelease: Boolean(item.prerelease),
            body: truncateText(body, MAX_SUMMARY_CHARS),
            url: String(item.html_url || ""),
            author,
            state: item.draft ? "draft" : (item.prerelease ? "prerelease" : "published"),
            conclusion: null,
          },
        };
      },
    };
  }

  if (kind === "workflow_runs") {
    const runId = item.id;
    if (runId === undefined || runId === null) return null;
    const status = String(item.status || "");
    const conclusion = item.conclusion === undefined || item.conclusion === null ? null : String(item.conclusion);
    const occurredAt = String(item.updated_at || item.created_at || "");
    const runNumber = Number.isSafeInteger(item.run_number) ? item.run_number : null;
    const workflowName = String(item.name || item.display_title || "Workflow");
    const displayTitle = String(item.display_title || workflowName);
    const author = String(item.triggering_actor?.login || item.actor?.login || "unknown");
    const externalEventId = `workflow_run:${runId}:${status}:${conclusion || "pending"}`;
    const summaryText = `${displayTitle} | branch=${item.head_branch || ""} | event=${item.event || ""} | status=${status} | conclusion=${conclusion || "pending"}`;
    return {
      kind,
      number: runNumber,
      externalEventId,
      bodySig: null,
      bodySigPrefix: null,
      occurredAt,
      buildEvent() {
        return {
          external_event_id: externalEventId,
          topic: "github.workflow_runs",
          title: truncateText(`${workflowName} #${runNumber ?? runId} (${conclusion || status})`, 256),
          summary: truncateText(summaryText, MAX_SUMMARY_CHARS),
          author,
          occurred_at: occurredAt,
          payload: {
            repo,
            kind: "workflow_runs",
            id: runId,
            number: runNumber,
            name: workflowName,
            display_title: displayTitle,
            workflow_id: item.workflow_id ?? null,
            head_branch: item.head_branch ? String(item.head_branch) : null,
            head_sha: item.head_sha ? String(item.head_sha) : null,
            event: item.event ? String(item.event) : null,
            url: String(item.html_url || ""),
            author,
            state: status,
            status,
            conclusion,
          },
        };
      },
    };
  }

  return null;
}

function ghExecutableCandidates() {
  const list = [];
  if (typeof process.env.GH_CLI_PATH === "string" && process.env.GH_CLI_PATH.trim()) {
    list.push(process.env.GH_CLI_PATH.trim());
  }
  list.push("gh");
  if (process.platform === "win32") {
    list.push("C:\\Program Files\\GitHub CLI\\gh.exe");
    if (process.env.LOCALAPPDATA) {
      list.push(`${process.env.LOCALAPPDATA}\\Programs\\GitHub CLI\\gh.exe`);
    }
  }
  return [...new Set(list)];
}

function defaultGhTokenReader({ signal } = {}) {
  return withLinkedAbortSignal({ signals: [signal], timeoutMs: 5000 }, async ({ signal: execSignal }) => {
    let lastError = null;
    for (const bin of ghExecutableCandidates()) {
      try {
        const { stdout } = await execFileAsync(bin, ["auth", "token"], {
          windowsHide: true,
          timeout: 5000,
          maxBuffer: 64 * 1024,
          signal: execSignal,
        });
        const token = String(stdout || "").trim();
        if (!token) {
          throw new CoreError("auth_unavailable", "gh auth token 未返回有效凭据");
        }
        return token;
      } catch (error) {
        if (error?.code === "ENOENT") {
          lastError = error;
          continue;
        }
        throw error;
      }
    }
    throw lastError ?? new CoreError("auth_unavailable", "未找到可用的 gh 可执行文件");
  });
}

function lookupAuthProfile(authProfiles, profileName) {
  if (!authProfiles) return undefined;
  if (authProfiles instanceof Map) {
    return authProfiles.has(profileName) ? authProfiles.get(profileName) : undefined;
  }
  if (isPlainObject(authProfiles) && Object.prototype.hasOwnProperty.call(authProfiles, profileName)) {
    return authProfiles[profileName];
  }
  return undefined;
}

export function createGithubProvider({
  apiBaseUrl = "https://api.github.com",
  fetchImpl = fetch,
  authProfiles = new Map(),
  ghTokenReader,
  now = () => Date.now(),
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  ghTokenCacheTtlMs = DEFAULT_GH_TOKEN_CACHE_TTL_MS,
  userAgent = "communication-core-event-hub/1.0",
} = {}) {
  let baseUrl;
  try {
    baseUrl = new URL(apiBaseUrl);
  } catch {
    throw new CoreError("invalid_input", "apiBaseUrl 必须是合法 URL");
  }
  const allowLoopbackHttp = baseUrl.protocol === "http:" && isLoopbackHost(baseUrl.hostname);
  assertAllowedUrl(baseUrl, allowLoopbackHttp);
  const normalizedBaseHref = baseUrl.href.replace(/\/+$/, "");

  let ghTokenCache = null;

  async function resolveAuthToken(authProfile, signal) {
    if (!authProfile) return null;

    const configured = lookupAuthProfile(authProfiles, authProfile);
    if (configured !== undefined) {
      let raw;
      if (typeof configured === "function") {
        raw = await configured({ signal, profile: authProfile });
      } else if (isPlainObject(configured) && typeof configured.token === "string") {
        raw = configured.token;
      } else if (typeof configured === "string") {
        raw = configured;
      }
      const token = typeof raw === "string" ? raw.trim() : "";
      if (!token) {
        throw new CoreError("auth_unavailable", `GitHub 凭据槽 ${authProfile} 未提供有效凭据`);
      }
      return token;
    }

    if (authProfile === "gh_cli") {
      const currentMs = now();
      if (ghTokenCache && ghTokenCache.token && currentMs < ghTokenCache.expiresAt) {
        return ghTokenCache.token;
      }
      try {
        const reader = typeof ghTokenReader === "function" ? ghTokenReader : defaultGhTokenReader;
        const raw = await reader({ signal });
        const token = typeof raw === "string" ? raw.trim() : "";
        if (!token) {
          throw new CoreError("auth_unavailable", "gh_cli 未返回有效凭据");
        }
        ghTokenCache = {
          token,
          expiresAt: now() + ghTokenCacheTtlMs,
        };
        return token;
      } catch (error) {
        if (error instanceof CoreError) throw error;
        throw new CoreError("auth_unavailable", "读取 gh_cli 凭据失败");
      }
    }

    throw new CoreError("auth_profile_not_found", `未找到名为 ${authProfile} 的 GitHub 凭据槽`);
  }

  async function fetchJsonEndpoint(endpointPath, { etag = null, token = null, signal, nowMs }) {
    const initialUrl = new URL(`${normalizedBaseHref}${endpointPath}`);
    assertAllowedUrl(initialUrl, allowLoopbackHttp);
    const initialHost = initialUrl.host.toLowerCase();

    let currentUrl = initialUrl;
    let sendAuth = Boolean(token);
    let redirects = 0;

    while (true) {
      const headers = {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": userAgent,
      };
      if (sendAuth && token) {
        headers.Authorization = `Bearer ${token}`;
      }
      if (etag) {
        headers["If-None-Match"] = etag;
      }

      const localController = new AbortController();
      const result = await withLinkedAbortSignal(
        { signals: [signal, localController.signal], timeoutMs: requestTimeoutMs },
        async ({ signal: reqSignal }) => {
          const response = await fetchImpl(currentUrl.href, {
            method: "GET",
            headers,
            redirect: "manual",
            signal: reqSignal,
          });

          const status = Number(response.status);
          if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
            const location = getHeader(response.headers, "location");
            await cancelResponseBody(response);
            if (!location) {
              throw new CoreError("upstream_error", `GitHub 返回 ${status} 重定向但缺少 Location 头`);
            }
            if (redirects >= MAX_REDIRECTS) {
              throw new CoreError("upstream_error", `GitHub 重定向超过最大跳数限制 (${MAX_REDIRECTS})`);
            }
            let nextUrl;
            try {
              nextUrl = new URL(location, currentUrl);
            } catch {
              throw new CoreError("upstream_error", "GitHub 重定向目标 URL 无效");
            }
            assertAllowedUrl(nextUrl, allowLoopbackHttp);
            if (nextUrl.host.toLowerCase() !== initialHost || nextUrl.protocol !== initialUrl.protocol) {
              sendAuth = false;
            }
            return { redirectUrl: nextUrl };
          }

          const retryAfterMs = parseBackoffMs(response.headers, nowMs);
          const responseEtag = getHeader(response.headers, "etag") || etag || null;

          if (status === 304) {
            await cancelResponseBody(response);
            return {
              status: 304,
              etag: responseEtag,
              data: null,
              retryAfterMs,
              rateLimited: false,
            };
          }

          if (status === 429 || (status === 403 && (retryAfterMs > 0 || getHeader(response.headers, "x-ratelimit-remaining") === "0"))) {
            await cancelResponseBody(response);
            return {
              status,
              etag: etag || null,
              data: null,
              retryAfterMs: retryAfterMs > 0 ? retryAfterMs : 60_000,
              rateLimited: true,
            };
          }

          if (status < 200 || status >= 300) {
            let excerpt = "";
            try {
              const errBuf = await readResponseBytesBounded(response, MAX_ERROR_BODY_BYTES, localController);
              excerpt = truncateText(errBuf.toString("utf8"), 300);
            } catch {
              await cancelResponseBody(response);
            }
            throw new CoreError("upstream_error", `GitHub API 请求失败 (HTTP ${status})${excerpt ? `: ${excerpt}` : ""}`, {
              status,
              retry_after_ms: retryAfterMs,
            });
          }

          const bodyBytes = await readResponseBytesBounded(response, maxResponseBytes, localController);
          let data = [];
          const text = bodyBytes.toString("utf8").trim();
          if (text) {
            try {
              data = JSON.parse(text);
            } catch {
              throw new CoreError("upstream_error", "GitHub API 返回了无效 JSON");
            }
          }

          return {
            status,
            etag: responseEtag,
            data,
            retryAfterMs,
            rateLimited: false,
          };
        },
      );

      if (result.redirectUrl) {
        currentUrl = result.redirectUrl;
        redirects += 1;
        continue;
      }
      return result;
    }
  }

  function validateSource(source) {
    if (!isPlainObject(source)) {
      throw new CoreError("invalid_input", "GitHub 事件源配置必须是对象");
    }

    for (const key of Object.keys(source)) {
      if (FORBIDDEN_SECRET_KEY_RE.test(key)) {
        throw new CoreError("invalid_input", `GitHub 事件源禁止传入明文凭据字段 "${key}"，请改用命名 auth_profile`);
      }
      if (!ALLOWED_SOURCE_KEYS.includes(key)) {
        throw new CoreError("invalid_input", `GitHub 事件源包含不支持的字段: ${key}`);
      }
    }

    if (typeof source.repo !== "string") {
      throw new CoreError("invalid_input", "GitHub 事件源缺少合法 repo 字段");
    }
    const repo = source.repo.trim();
    if (!REPO_RE.test(repo)) {
      throw new CoreError("invalid_input", "repo 必须符合 owner/repo 格式");
    }
    const [owner, repoName] = repo.split("/");
    if (owner === "." || owner === ".." || repoName === "." || repoName === "..") {
      throw new CoreError("invalid_input", "repo 名称不合法");
    }

    let events;
    if (source.events === undefined) {
      events = [...DEFAULT_EVENTS];
    } else {
      if (!Array.isArray(source.events) || source.events.length === 0) {
        throw new CoreError("invalid_input", "events 必须是非空数组");
      }
      const deduped = new Set();
      for (const rawEvent of source.events) {
        if (typeof rawEvent !== "string" || !SUPPORTED_EVENTS.includes(rawEvent)) {
          throw new CoreError("invalid_input", `不支持的 GitHub 事件类型: ${String(rawEvent)}`);
        }
        deduped.add(rawEvent);
      }
      events = [...deduped].sort();
    }
    events = [...new Set(events)].sort();

    let authProfile = null;
    if (source.auth_profile !== undefined && source.auth_profile !== null && source.auth_profile !== "") {
      if (typeof source.auth_profile !== "string") {
        throw new CoreError("invalid_input", "auth_profile 必须是字符串");
      }
      const trimmedProfile = source.auth_profile.trim();
      if (!trimmedProfile || RAW_TOKEN_VALUE_RE.test(trimmedProfile) || !AUTH_PROFILE_RE.test(trimmedProfile)) {
        throw new CoreError("invalid_input", "auth_profile 必须是合法的命名凭据槽名，禁止填写明文 token");
      }
      authProfile = trimmedProfile;
    }

    let perPage = DEFAULT_PER_PAGE;
    if (source.per_page !== undefined) {
      if (!Number.isSafeInteger(source.per_page) || source.per_page < 1 || source.per_page > MAX_PER_PAGE) {
        throw new CoreError("invalid_input", `per_page 必须是 1..${MAX_PER_PAGE} 的整数`);
      }
      perPage = source.per_page;
    }

    let state = "open";
    if (source.state !== undefined) {
      if (typeof source.state !== "string" || !ALLOWED_STATES.includes(source.state)) {
        throw new CoreError("invalid_input", "state 仅支持 open / closed / all");
      }
      state = source.state;
    }

    const normalizedSource = {
      repo,
      events,
      auth_profile: authProfile,
      per_page: perPage,
      state,
    };

    const keyParts = [
      `github:${repo.toLowerCase()}`,
      `auth=${authProfile ?? "anonymous"}`,
      `events=${events.join(",")}`,
    ];
    if (state !== "open") keyParts.push(`state=${state}`);
    if (perPage !== DEFAULT_PER_PAGE) keyParts.push(`per_page=${perPage}`);

    return {
      normalizedSource,
      sourceKey: keyParts.join("|"),
      defaultPollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      minPollIntervalMs: MIN_POLL_INTERVAL_MS,
    };
  }

  async function seed(source, { signal, pollState, nowMs = now() } = {}) {
    const { normalizedSource } = validateSource(source);
    const state = parsePollState(pollState);
    const cursor = parseCursor({ seeded: true });
    const seenSet = new Set(cursor.seen_ids);
    const bodySigSet = new Set(cursor.body_sigs);

    if (nowMs < state.backoff_until) {
      return {
        cursor,
        pollState: state,
      };
    }

    const token = await resolveAuthToken(normalizedSource.auth_profile, signal);
    let maxRetryAfterMs = 0;

    for (const kind of normalizedSource.events) {
      const endpointPath = buildEndpointPath(normalizedSource, kind);
      const fetched = await fetchJsonEndpoint(endpointPath, {
        etag: null,
        token,
        signal,
        nowMs,
      });

      if (fetched.retryAfterMs > maxRetryAfterMs) {
        maxRetryAfterMs = fetched.retryAfterMs;
      }
      if (fetched.rateLimited) {
        state.backoff_until = Math.max(state.backoff_until, nowMs + fetched.retryAfterMs);
        break;
      }
      if (fetched.etag) {
        state.etags[kind] = fetched.etag;
      }

      const items = extractItemsForKind(kind, fetched.data);
      for (const item of items) {
        const candidate = normalizeCandidate(normalizedSource, kind, item);
        if (!candidate) continue;
        appendBounded(cursor.seen_ids, seenSet, candidate.externalEventId, MAX_SEEN_IDS);
        if (candidate.bodySig) {
          replaceBoundedByPrefix(cursor.body_sigs, bodySigSet, candidate.bodySigPrefix, candidate.bodySig, MAX_BODY_SIGS);
        }
      }
    }

    if (maxRetryAfterMs > 0) {
      state.backoff_until = Math.max(state.backoff_until, nowMs + maxRetryAfterMs);
    }
    state.last_polled_at = nowMs;

    return {
      cursor,
      pollState: state,
    };
  }

  async function poll({ source, subscriptions = [], pollState, signal, nowMs = now() } = {}) {
    const rawSource = source ?? subscriptions[0]?.source;
    const { normalizedSource } = validateSource(rawSource);
    const nextPollState = parsePollState(pollState);

    const eventsBySubId = new Map();
    const nextCursorBySubId = new Map();

    if (nowMs < nextPollState.backoff_until) {
      for (const sub of subscriptions) {
        const subId = sub.subscription_id ?? sub.id;
        if (!subId) continue;
        eventsBySubId.set(subId, []);
        nextCursorBySubId.set(subId, parseCursor(sub.cursor));
      }
      return {
        eventsBySubId,
        nextCursorBySubId,
        nextPollState,
        retryAfterMs: Math.max(1, nextPollState.backoff_until - nowMs),
      };
    }

    const token = await resolveAuthToken(normalizedSource.auth_profile, signal);
    const candidatesByKind = new Map();
    let maxRetryAfterMs = 0;
    const needsFullSnapshot = subscriptions.some(sub => {
      const parsed = parseCursor(sub.cursor);
      return !parsed.seeded && parsed.seen_ids.length === 0;
    });

    const fetchedList = await Promise.all(normalizedSource.events.map(async kind => {
      const endpointPath = buildEndpointPath(normalizedSource, kind);
      const prevEtag = !needsFullSnapshot && typeof nextPollState.etags[kind] === "string" ? nextPollState.etags[kind] : null;
      const fetched = await fetchJsonEndpoint(endpointPath, {
        etag: prevEtag,
        token,
        signal,
        nowMs,
      });
      return { kind, fetched };
    }));

    for (const { kind, fetched } of fetchedList) {
      if (fetched.retryAfterMs > maxRetryAfterMs) {
        maxRetryAfterMs = fetched.retryAfterMs;
      }
      if (fetched.rateLimited) {
        nextPollState.backoff_until = Math.max(nextPollState.backoff_until, nowMs + fetched.retryAfterMs);
        continue;
      }
      if (fetched.status === 304) {
        if (fetched.etag) nextPollState.etags[kind] = fetched.etag;
        candidatesByKind.set(kind, []);
        continue;
      }
      if (fetched.etag) {
        nextPollState.etags[kind] = fetched.etag;
      }

      const rawItems = extractItemsForKind(kind, fetched.data);
      const candidates = [];
      for (const item of rawItems) {
        const candidate = normalizeCandidate(normalizedSource, kind, item);
        if (candidate) candidates.push(candidate);
      }
      candidates.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
      candidatesByKind.set(kind, candidates);

      if (fetched.retryAfterMs > 0) {
        nextPollState.backoff_until = Math.max(nextPollState.backoff_until, nowMs + fetched.retryAfterMs);
      }
    }

    if (maxRetryAfterMs > 0) {
      nextPollState.backoff_until = Math.max(nextPollState.backoff_until, nowMs + maxRetryAfterMs);
    }
    nextPollState.last_polled_at = nowMs;

    for (const sub of subscriptions) {
      const subId = sub.subscription_id ?? sub.id;
      if (!subId) continue;

      const cursor = parseCursor(sub.cursor);
      const seenSet = new Set(cursor.seen_ids);
      const bodySigSet = new Set(cursor.body_sigs);
      const emitted = [];

      for (const kind of normalizedSource.events) {
        const candidates = candidatesByKind.get(kind);
        if (!candidates || candidates.length === 0) continue;

        for (const candidate of candidates) {
          if (seenSet.has(candidate.externalEventId)) continue;

          if (candidate.bodySig && bodySigSet.has(candidate.bodySig)) {
            appendBounded(cursor.seen_ids, seenSet, candidate.externalEventId, MAX_SEEN_IDS);
            continue;
          }

          const hadPriorBodySig = Boolean(
            candidate.bodySigPrefix && cursor.body_sigs.some(sig => sig.startsWith(candidate.bodySigPrefix)),
          );
          emitted.push(candidate.buildEvent(hadPriorBodySig));

          appendBounded(cursor.seen_ids, seenSet, candidate.externalEventId, MAX_SEEN_IDS);
          if (candidate.bodySig) {
            replaceBoundedByPrefix(cursor.body_sigs, bodySigSet, candidate.bodySigPrefix, candidate.bodySig, MAX_BODY_SIGS);
          }
        }
      }

      cursor.seeded = true;
      eventsBySubId.set(subId, emitted);
      nextCursorBySubId.set(subId, cursor);
    }

    const output = {
      eventsBySubId,
      nextCursorBySubId,
      nextPollState,
    };
    if (maxRetryAfterMs > 0) {
      output.retryAfterMs = maxRetryAfterMs;
    }
    return output;
  }

  function close() {
    ghTokenCache = null;
  }

  return {
    name: "github",
    validateSource,
    seed,
    poll,
    close,
  };
}
