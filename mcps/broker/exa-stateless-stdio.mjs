import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ExaKeyPool,
  buildExaEndpointConfig,
  classifyExaFailure,
  classifyExaToolResult,
} from "./exa-key-pool.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const toolkitMcpRoot = process.env.CODEX_TOOLKIT_MCP_ROOT || path.resolve(__dirname, "..");
const memoryStoreRoot = process.env.MEMORY_STORE_MCP_ROOT || path.join(toolkitMcpRoot, "memory-store");

function resolveSdkRoot() {
  const candidates = [
    process.env.CODEX_MCP_BROKER_SDK_ROOT,
    path.join(__dirname, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm"),
    path.join(memoryStoreRoot, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (
      fs.existsSync(path.join(candidate, "server", "index.js")) &&
      fs.existsSync(path.join(candidate, "server", "stdio.js")) &&
      fs.existsSync(path.join(candidate, "client", "index.js")) &&
      fs.existsSync(path.join(candidate, "types.js"))
    ) {
      return candidate;
    }
  }
  throw new Error(`MCP SDK not found. Checked: ${candidates.join(", ")}`);
}

const sdkRoot = resolveSdkRoot();

const [{ Server }, { StdioServerTransport }, types] = await Promise.all([
  import(pathToFileURL(path.join(sdkRoot, "server", "index.js")).href),
  import(pathToFileURL(path.join(sdkRoot, "server", "stdio.js")).href),
  import(pathToFileURL(path.join(sdkRoot, "types.js")).href),
]);

const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListResourceTemplatesRequestSchema,
} = types;

const MAX_FORBIDDEN_CREDENTIALS_PER_CALL = 2;

const fallbackTools = [
  {
    name: "web_search_exa",
    description:
      "Search the web for current information and return clean text content from top results.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Natural language search query. Describe the ideal page rather than only keywords.",
        },
        numResults: {
          type: "number",
          description: "Number of search results to return.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "web_fetch_exa",
    description:
      "Read one or more webpages as clean markdown after search results are insufficient or a URL is known.",
    inputSchema: {
      type: "object",
      properties: {
        urls: {
          type: "array",
          description: "URLs to read. Batch multiple URLs in one call.",
          items: { type: "string" },
        },
        maxCharacters: {
          type: "number",
          description: "Maximum characters to extract per page.",
        },
      },
      required: ["urls"],
      additionalProperties: false,
    },
  },
];

function loadPrivateEnv() {
  const privateEnvPath = path.join(__dirname, "broker-private.env.json");
  if (!fs.existsSync(privateEnvPath)) {
    return;
  }
  try {
    const privateEnv = JSON.parse(
      fs.readFileSync(privateEnvPath, "utf8").replace(/^\uFEFF/, ""),
    );
    for (const [key, value] of Object.entries(privateEnv)) {
      if (key && value !== undefined && value !== null && String(value) !== "" && !process.env[key]) {
        process.env[key] = String(value);
      }
    }
  } catch (error) {
    console.error(`[exa-stateless] private env load failed: ${error.message}`);
  }
}

function createRetryableResponseError(message, code, cause) {
  const error = cause ? new Error(message, { cause }) : new Error(message);
  error.code = code;
  error.exaRetryable = true;
  return error;
}

function isExpectedJsonOrSseContentType(contentType) {
  const ct = String(contentType || "").trim().toLowerCase();
  if (!ct) {
    return true;
  }
  if (ct.includes("html")) {
    return false;
  }
  return ct.includes("json") || ct.includes("text/event-stream");
}

function isTruncatedJsonPayload(data, contentType, parseError) {
  if (!isExpectedJsonOrSseContentType(contentType)) {
    return false;
  }
  const trimmed = String(data || "").trim();
  if (!trimmed || /^</.test(trimmed)) {
    return false;
  }
  if (!/^[\[{]/.test(trimmed)) {
    return false;
  }
  return /unexpected end of json input|unterminated string|unterminated fractional number/i.test(
    String(parseError?.message || ""),
  );
}

function parseMcpResponse(text, contentType = "") {
  const rawText = String(text ?? "");
  const expectedStructured = isExpectedJsonOrSseContentType(contentType);
  if (!rawText.trim()) {
    if (expectedStructured) {
      throw createRetryableResponseError("Exa empty response body", "EXA_EMPTY_RESPONSE");
    }
    throw new Error("Exa empty non-JSON response body");
  }
  const dataLines = [];
  for (const line of rawText.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  const hasSseData = dataLines.length > 0;
  const data = hasSseData ? dataLines.join("\n") : rawText;
  if (!data.trim()) {
    if (expectedStructured || hasSseData) {
      throw createRetryableResponseError("Exa empty SSE data payload", "EXA_EMPTY_RESPONSE");
    }
    throw new Error("Exa empty response payload");
  }
  try {
    return JSON.parse(data);
  } catch (error) {
    if (error instanceof SyntaxError && isTruncatedJsonPayload(data, contentType, error)) {
      throw createRetryableResponseError(
        `Exa truncated JSON response: ${error.message}`,
        "EXA_TRUNCATED_JSON",
        error,
      );
    }
    throw error;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redactSecrets(value) {
  return String(value ?? "")
    .replace(/(exaApiKey=)[^&\s"']+/gi, "$1<redacted>")
    .replace(/(EXA_API_KEY["':=\s]+)[A-Za-z0-9_-]{16,}/gi, "$1<redacted>");
}

function flattenErrorChain(error) {
  const chain = [];
  const seen = new Set();
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

function describeError(error) {
  return flattenErrorChain(error)
    .map((item) => {
      const name = item.name || item.constructor?.name || "Error";
      const message = item.message || String(item);
      const code = item.code ? ` code=${item.code}` : "";
      return `${name}: ${message}${code}`;
    })
    .map(redactSecrets)
    .join(" <- ");
}

function isRetryableTransportError(error) {
  const retryableCodes = new Set([
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "ENOTFOUND",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET",
  ]);
  return flattenErrorChain(error).some((item) => {
    const message = String(item.message || "");
    return (
      item.exaRetryable === true ||
      retryableCodes.has(item.code) ||
      message === "fetch failed"
    );
  });
}

async function postRemoteMcpOnce(endpoint, method, params, timeoutMs) {
  if (!endpoint?.url) {
    throw new Error("Exa remote endpoint is not configured");
  }
  if (timeoutMs <= 0) {
    throw new Error(`Exa ${method} timed out before dispatch`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Exa ${method} timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    if (endpoint.apiKey) {
      headers["x-api-key"] = endpoint.apiKey;
    }
    const response = await fetch(endpoint.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: params ?? {},
      }),
      signal: controller.signal,
    });
    const contentType = response.headers.get("content-type") || "";
    if (!response.ok) {
      let text = "";
      try {
        text = await response.text();
      } catch (readError) {
        const error = new Error(
          redactSecrets(`Exa HTTP ${response.status} (body read failed): ${describeError(readError)}`),
          { cause: readError },
        );
        error.exaStatus = response.status;
        error.exaBody = "";
        throw error;
      }
      const error = new Error(redactSecrets(`Exa HTTP ${response.status}: ${text.slice(0, 500)}`));
      error.exaStatus = response.status;
      error.exaBody = text;
      throw error;
    }
    if (response.status === 204) {
      const error = new Error("Exa HTTP 204: No Content");
      error.exaStatus = 204;
      error.exaBody = "";
      throw error;
    }
    let text;
    try {
      text = await response.text();
    } catch (readError) {
      if (controller.signal.aborted) {
        throw readError;
      }
      throw createRetryableResponseError(
        `Exa response body read failed: ${describeError(readError)}`,
        "EXA_BODY_READ_FAILED",
        readError,
      );
    }
    const message = parseMcpResponse(text, contentType);
    if (message.error) {
      const detail = message.error.message || JSON.stringify(message.error);
      const error = new Error(redactSecrets(`Exa MCP ${message.error.code ?? "error"}: ${detail}`));
      error.exaBody = detail;
      throw error;
    }
    return message.result;
  } finally {
    clearTimeout(timer);
  }
}

async function postRemoteMcp(endpoint, method, params, deadlineMs, options = {}) {
  const maxAttempts = Math.max(
    1,
    Number(options.maxAttempts ?? process.env.EXA_STATELESS_MAX_ATTEMPTS ?? 3),
  );
  const retryDelayMs = Math.max(
    0,
    Number(options.retryDelayMs ?? process.env.EXA_STATELESS_RETRY_DELAY_MS ?? 500),
  );
  let lastError;
  let attemptsMade = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      lastError = lastError || new Error(`Exa ${method} timed out before attempt ${attempt}`);
      break;
    }
    attemptsMade = attempt;
    try {
      return await postRemoteMcpOnce(endpoint, method, params, remainingMs);
    } catch (error) {
      lastError = error;
      const delayMs = retryDelayMs * attempt;
      const canRetry =
        attempt < maxAttempts &&
        isRetryableTransportError(error) &&
        Date.now() + delayMs < deadlineMs;
      if (!canRetry) {
        break;
      }
      console.error(
        `[exa-stateless] ${endpoint.name} ${method} retry ${attempt + 1}/${maxAttempts} after ${describeError(error)}`,
      );
      await sleep(delayMs);
    }
  }

  const wrapped = new Error(
    `Exa ${method} failed after ${attemptsMade}/${maxAttempts} attempt(s): ${describeError(lastError)}`,
    { cause: lastError },
  );
  if (lastError && typeof lastError === "object") {
    if (lastError.exaStatus !== undefined) {
      wrapped.exaStatus = lastError.exaStatus;
    }
    if (lastError.exaBody !== undefined) {
      wrapped.exaBody = lastError.exaBody;
    }
    if (lastError.exaRetryable !== undefined) {
      wrapped.exaRetryable = lastError.exaRetryable;
    }
    if (lastError.code !== undefined) {
      wrapped.code = lastError.code;
    }
  }
  throw wrapped;
}

loadPrivateEnv();

const endpointConfig = buildExaEndpointConfig(process.env);
const keyPool = new ExaKeyPool({
  endpoints: endpointConfig.endpoints,
  statePath: endpointConfig.statePath,
  cooldownMs: endpointConfig.cooldownMs,
  cooldownJitterMs: endpointConfig.cooldownJitterMs,
  rateLimitCooldownMs: endpointConfig.rateLimitCooldownMs,
  forbiddenCooldownMs: endpointConfig.forbiddenCooldownMs,
});
const listTimeoutMs = Number(process.env.EXA_STATELESS_LIST_TIMEOUT_MS || 5000);
const callTimeoutMs = Number(process.env.EXA_STATELESS_CALL_TIMEOUT_MS || 70000);
const listMaxAttempts = Math.max(1, Number(process.env.EXA_STATELESS_LIST_MAX_ATTEMPTS || 1));
const callMaxAttempts = Math.max(
  1,
  Number(process.env.EXA_STATELESS_CALL_MAX_ATTEMPTS || process.env.EXA_STATELESS_MAX_ATTEMPTS || 5),
);
const remoteToolsListEnabled = process.env.EXA_STATELESS_REMOTE_TOOLS_LIST === "1";

console.error(
  `[exa-stateless] endpoint pool ready: credentials=${endpointConfig.endpoints.length} publicFallback=${Boolean(endpointConfig.publicEndpoint)} state=${endpointConfig.statePath}`,
);

async function postRemoteMcpWithPool(method, params, timeoutMs, options = {}) {
  const attemptedIds = new Set();
  const deadlineMs = Date.now() + Math.max(1, Number(timeoutMs || 1));
  let lastResult;
  let lastError;
  let forbiddenAttempts = 0;
  let stoppedByForbiddenCap = false;

  while (true) {
    if (deadlineMs - Date.now() <= 0) {
      break;
    }
    const selection = keyPool.select(attemptedIds);
    if (!selection) {
      break;
    }
    attemptedIds.add(selection.endpoint.id);
    try {
      const result = await postRemoteMcp(selection.endpoint, method, params, deadlineMs, options);
      const failure = classifyExaToolResult(result);
      if (!failure) {
        keyPool.reportSuccess(selection);
        return result;
      }
      if (
        failure.kind === "quota" ||
        failure.kind === "rate_limit" ||
        failure.kind === "auth" ||
        failure.kind === "forbidden"
      ) {
        keyPool.reportFailure(selection, failure);
        console.error(
          `[exa-stateless] ${selection.endpoint.name} ${failure.kind} -> ${failure.reason}`,
        );
        lastResult = result;
        if (failure.kind === "forbidden") {
          forbiddenAttempts += 1;
          if (forbiddenAttempts >= MAX_FORBIDDEN_CREDENTIALS_PER_CALL) {
            stoppedByForbiddenCap = true;
            console.error(
              `[exa-stateless] ${method} stopping failover after ${forbiddenAttempts} forbidden responses`,
            );
            break;
          }
        }
        continue;
      }
      keyPool.reportSuccess(selection);
      return result;
    } catch (error) {
      const failure = classifyExaFailure(
        error.exaBody !== undefined ? error.exaBody : error.message,
        error.exaStatus,
      );
      if (failure) {
        keyPool.reportFailure(selection, failure);
        console.error(
          `[exa-stateless] ${selection.endpoint.name} ${failure.kind} -> ${failure.reason}`,
        );
        lastError = error;
        if (failure.kind === "forbidden") {
          forbiddenAttempts += 1;
          if (forbiddenAttempts >= MAX_FORBIDDEN_CREDENTIALS_PER_CALL) {
            stoppedByForbiddenCap = true;
            console.error(
              `[exa-stateless] ${method} stopping failover after ${forbiddenAttempts} forbidden responses`,
            );
            break;
          }
        }
        continue;
      }
      keyPool.release(selection);
      throw error;
    }
  }

  if (stoppedByForbiddenCap) {
    if (lastError) {
      throw lastError;
    }
    if (lastResult) {
      return lastResult;
    }
  }

  if (endpointConfig.publicEndpoint && deadlineMs - Date.now() > 0) {
    console.error(`[exa-stateless] ${method} using public fallback`);
    return postRemoteMcp(
      endpointConfig.publicEndpoint,
      method,
      params,
      deadlineMs,
      options,
    );
  }
  if (lastResult) {
    return lastResult;
  }
  if (lastError) {
    throw lastError;
  }
  throw new Error("No Exa endpoint is currently available");
}

const server = new Server(
  { name: "codex-exa-stateless-bridge", version: "0.3.0" },
  {
    capabilities: {
      tools: { listChanged: true },
      resources: { listChanged: true, subscribe: false },
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (!remoteToolsListEnabled) {
    return { tools: fallbackTools };
  }
  try {
    const result = await postRemoteMcpWithPool("tools/list", {}, listTimeoutMs, {
      maxAttempts: listMaxAttempts,
    });
    if (Array.isArray(result?.tools) && result.tools.length > 0) {
      return result;
    }
  } catch (error) {
    console.error(`[exa-stateless] tools/list fallback: ${error.message}`);
  }
  return { tools: fallbackTools };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  return postRemoteMcpWithPool("tools/call", request.params, callTimeoutMs, {
    maxAttempts: callMaxAttempts,
  });
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));
server.setRequestHandler(ReadResourceRequestSchema, async () => {
  throw new Error("Exa stateless bridge does not expose resources");
});

const transport = new StdioServerTransport();
await server.connect(transport);
