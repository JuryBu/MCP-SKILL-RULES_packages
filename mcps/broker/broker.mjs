import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
  normalizeBackendStartupTimeoutMs,
  resolveEndpointStartupTimeoutMs,
} from "./endpoint-config.mjs";
import {
  attachBrokerRequestMeta,
  createBackendRequestOptions,
  createBrokerBackendTimeoutResult,
  createBrokerRequestTimeoutError,
  isFatalBackendTransportError,
  isRequestTimeoutError,
  remainingBudgetMs,
  resolveToolCallBudget,
  shouldResetBackendAfterToolsListFailure,
  shouldTrackBackendWork,
} from "./request-lifecycle.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const privateEnvPath = path.join(__dirname, "broker-private.env.json");

function readPrivateEnvSnapshot() {
  if (!fs.existsSync(privateEnvPath)) return;
  try {
    return JSON.parse(fs.readFileSync(privateEnvPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    console.error(`[codex-mcp-broker] private env load failed: ${error.message}`);
    return null;
  }
}

function bootstrapPrivateEnv() {
  const privateEnv = readPrivateEnvSnapshot();
  if (!privateEnv) return;
  try {
    for (const [key, value] of Object.entries(privateEnv)) {
      if (key && value !== undefined && value !== null && String(value) !== "" && !process.env[key]) {
        process.env[key] = String(value);
      }
    }
  } catch (error) {
    console.error(`[codex-mcp-broker] private env apply failed: ${error.message}`);
  }
}

bootstrapPrivateEnv();

const toolkitMcpRoot = process.env.CODEX_TOOLKIT_MCP_ROOT || path.resolve(__dirname, "..");
const toolkitDataRoot = process.env.CODEX_TOOLKIT_DATA_ROOT || path.join(os.homedir(), ".codex-toolkit");
const brokerRoot = process.env.CODEX_TOOLKIT_BROKER_ROOT || __dirname;
const memoryStoreRoot = process.env.MEMORY_STORE_MCP_ROOT || path.join(toolkitMcpRoot, "memory-store");
const webFetcherRoot = process.env.WEB_FETCHER_MCP_ROOT || path.join(toolkitMcpRoot, "web-fetcher");
const sandboxRoot = process.env.SANDBOX_MCP_ROOT || path.join(toolkitMcpRoot, "sandbox");
const subagentRoot = process.env.SUBAGENT_MCP_ROOT || path.join(toolkitMcpRoot, "mcp-subagent");
const napcatRoot = process.env.NAPCAT_MCP_ROOT || path.join(toolkitMcpRoot, "napcat-mcp");
const napcatEnabled = process.env.CODEX_TOOLKIT_ENABLE_NAPCAT_MCP === "1";
const communicationCoreRoot = process.env.COMMUNICATION_CORE_MCP_ROOT || path.join(toolkitMcpRoot, "communication-core");
const communicationCoreEnabled = process.env.CODEX_TOOLKIT_ENABLE_COMMUNICATION_CORE_MCP === "1";
const wechatDocsRoot = process.env.WECHAT_DOCS_MCP_ROOT || path.join(toolkitMcpRoot, "wechat-docs-mcp");
const wechatDocsPython = process.env.WECHAT_DOCS_MCP_PYTHON || "python";
const wechatDocsEnabled = process.env.CODEX_TOOLKIT_ENABLE_WECHAT_DOCS_MCP === "1";
const superswarmEnabled = process.env.CODEX_TOOLKIT_ENABLE_SUPERSWARM_MCP === "1";
const superswarmDataRoot = process.env.SUPERSWARM_DATA_ROOT || path.join(toolkitDataRoot, "superswarm");
const superswarmCoreExe = process.env.SUPERSWARM_CORE_EXE
  || path.join(superswarmDataRoot, "bin", process.platform === "win32" ? "superswarm-core.exe" : "superswarm-core");
const nodeCommand = process.execPath;
const brokerControlToken = process.env.CODEX_MCP_BROKER_CONTROL_TOKEN || process.env.NAPCAT_MCP_TOKEN || "";

function resolveSdkRoot() {
  const candidates = [
    process.env.CODEX_MCP_BROKER_SDK_ROOT,
    path.join(__dirname, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm"),
    path.join(memoryStoreRoot, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (
      fs.existsSync(path.join(candidate, "server", "index.js")) &&
      fs.existsSync(path.join(candidate, "client", "index.js")) &&
      fs.existsSync(path.join(candidate, "types.js"))
    ) {
      return candidate;
    }
  }
  throw new Error(`MCP SDK not found. Checked: ${candidates.join(", ")}`);
}

const sdkRoot = resolveSdkRoot();

const [
  { Server },
  { StreamableHTTPServerTransport },
  { Client },
  { StdioClientTransport },
  types,
] = await Promise.all([
  import(pathToFileURL(path.join(sdkRoot, "server", "index.js")).href),
  import(pathToFileURL(path.join(sdkRoot, "server", "streamableHttp.js")).href),
  import(pathToFileURL(path.join(sdkRoot, "client", "index.js")).href),
  import(pathToFileURL(path.join(sdkRoot, "client", "stdio.js")).href),
  import(pathToFileURL(path.join(sdkRoot, "types.js")).href),
]);

const {
  ListToolsRequestSchema,
  ListToolsResultSchema,
  CallToolRequestSchema,
  CallToolResultSchema,
  ListResourcesRequestSchema,
  ListResourcesResultSchema,
  ReadResourceRequestSchema,
  ReadResourceResultSchema,
  ListResourceTemplatesRequestSchema,
  ListResourceTemplatesResultSchema,
  isInitializeRequest,
} = types;

const port = Number(process.env.CODEX_MCP_BROKER_PORT || 14588);
const host = process.env.CODEX_MCP_BROKER_HOST || "127.0.0.1";
const brokerDataRoot = path.join(toolkitDataRoot, "broker");
const logPath = process.env.CODEX_MCP_BROKER_LOG || path.join(brokerDataRoot, "broker.log");
const statePath = process.env.CODEX_MCP_BROKER_STATE || path.join(brokerDataRoot, "broker-state.json");
const configuredRequestTimeoutMs = Number(process.env.CODEX_MCP_BROKER_REQUEST_TIMEOUT_MS || 120000);
const requestTimeoutMs = Number.isFinite(configuredRequestTimeoutMs) && configuredRequestTimeoutMs > 0
  ? Math.floor(configuredRequestTimeoutMs)
  : 120000;
const defaultBackendStartupTimeoutMs = DEFAULT_BACKEND_STARTUP_TIMEOUT_MS;
const configuredWaitTimeoutCapMs = Number(process.env.CODEX_MCP_BROKER_WAIT_TIMEOUT_MS || 1800000);
const waitTimeoutCapMs = Number.isFinite(configuredWaitTimeoutCapMs) && configuredWaitTimeoutCapMs > 0
  ? Math.max(requestTimeoutMs, Math.floor(configuredWaitTimeoutCapMs))
  : Math.max(requestTimeoutMs, 1800000);
const sessionIdleMs = Number(process.env.CODEX_MCP_BROKER_SESSION_IDLE_MS || 6 * 60 * 60 * 1000);

const exaMcpRemoteUrl = process.env.EXA_MCP_REMOTE_URL || process.env.CODEX_TOOLKIT_EXA_MCP_REMOTE_URL || "";

const exaToolsListFallback = [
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

const endpoints = {
  playwright: {
    path: "/playwright/mcp",
    command: "cmd.exe",
    args: ["/d", "/s", "/c", "npx.cmd @playwright/mcp@latest"],
    cwd: __dirname,
    resources: false,
    env: {
      CODEX_MCP_WRAPPER: "1",
      CODEX_MCP_TOOL_NAME: "playwright",
    },
  },
  "sequential-thinking": {
    path: "/sequential-thinking/mcp",
    command: "cmd.exe",
    args: ["/d", "/s", "/c", "npx.cmd -y @modelcontextprotocol/server-sequential-thinking"],
    cwd: __dirname,
    resources: false,
    env: {
      CODEX_MCP_WRAPPER: "1",
      CODEX_MCP_TOOL_NAME: "sequential-thinking",
    },
  },
  exa: {
    path: "/exa/mcp",
    command: nodeCommand,
    args: [path.join(__dirname, "exa-stateless-stdio.mjs")],
    cwd: __dirname,
    resources: false,
    cacheToolsList: true,
    resetBackendOnToolsListError: true,
    toolsListConnectTimeoutMs: Number(process.env.CODEX_MCP_BROKER_EXA_TOOLS_LIST_CONNECT_TIMEOUT_MS || 8000),
    toolsListTimeoutMs: Number(process.env.CODEX_MCP_BROKER_EXA_TOOLS_LIST_TIMEOUT_MS || 8000),
    toolsListFallback: exaMcpRemoteUrl ? exaToolsListFallback : null,
    env: {
      CODEX_MCP_WRAPPER: "1",
      CODEX_MCP_TOOL_NAME: "exa",
      EXA_MCP_REMOTE_URL: exaMcpRemoteUrl,
    },
  },
  "memory-store": {
    path: "/memory-store/mcp",
    command: nodeCommand,
    args: [path.join(memoryStoreRoot, "dist", "index.js")],
    cwd: memoryStoreRoot,
    env: {
      CODEX_MCP_WRAPPER: "1",
      CODEX_MCP_TOOL_NAME: "memory-store",
      MEMORY_STORE_ENABLE_DUPLICATE_RETIREMENT: "0",
    },
  },
  "web-fetcher": {
    path: "/web-fetcher/mcp",
    command: nodeCommand,
    args: [path.join(webFetcherRoot, "dist", "index.js")],
    cwd: webFetcherRoot,
    env: {
      CODEX_MCP_WRAPPER: "1",
      CODEX_MCP_TOOL_NAME: "web-fetcher",
      WEB_FETCHER_ENABLE_DUPLICATE_RETIREMENT: "0",
    },
  },
  sandbox: {
    path: "/sandbox/mcp",
    command: nodeCommand,
    args: [path.join(sandboxRoot, "dist", "index.js")],
    cwd: sandboxRoot,
    resetBackendAfterToolsListFailures: 2,
    env: {
      CODEX_MCP_WRAPPER: "1",
      CODEX_MCP_TOOL_NAME: "sandbox",
      SANDBOX_ENABLE_DUPLICATE_RETIREMENT: "0",
    },
  },
  ...(communicationCoreEnabled ? {
    "communication-core": {
      path: "/communication-core/mcp",
      command: nodeCommand,
      args: [path.join(communicationCoreRoot, "scripts", "broker-stdio.mjs")],
      cwd: communicationCoreRoot,
      resources: false,
      env: {
        CODEX_MCP_WRAPPER: "1",
        CODEX_MCP_TOOL_NAME: "communication-core",
        COMMUNICATION_CORE_FACADE_REGISTRY: process.env.COMMUNICATION_CORE_FACADE_REGISTRY || "",
      },
    },
  } : {}),
  ...(napcatEnabled ? {
    napcat: {
      path: "/napcat/mcp",
      command: nodeCommand,
      args: [path.join(napcatRoot, "src", "index.mjs")],
      cwd: napcatRoot,
      env: {
        CODEX_MCP_WRAPPER: "1",
        CODEX_MCP_TOOL_NAME: "napcat",
        MCP_SDK_ROOT: sdkRoot,
        NAPCAT_MCP_BINDING_PATH: process.env.NAPCAT_MCP_BINDING_PATH || path.join(toolkitDataRoot, "napcat-mcp", "binding.json"),
        NAPCAT_MCP_STATE_PATH: process.env.NAPCAT_MCP_STATE_PATH || path.join(toolkitDataRoot, "napcat-mcp", "state", "dedupe.json"),
        NAPCAT_TASK_REGISTRY_PATH: process.env.NAPCAT_TASK_REGISTRY_PATH || path.join(toolkitDataRoot, "napcat-mcp", "state", "task-registry.json"),
        NAPCAT_TASK_ROUTER_RUNTIME_PATH: process.env.NAPCAT_TASK_ROUTER_RUNTIME_PATH || path.join(toolkitDataRoot, "napcat-mcp", "state", "task-router-runtime.json"),
        NAPCAT_TASK_ROUTER_LOG_PATH: process.env.NAPCAT_TASK_ROUTER_LOG_PATH || path.join(toolkitDataRoot, "napcat-mcp", "state", "task-router.jsonl"),
        NAPCAT_TASK_ROUTER_STOP_PATH: process.env.NAPCAT_TASK_ROUTER_STOP_PATH || path.join(toolkitDataRoot, "napcat-mcp", "state", "task-router.stop"),
        NAPCAT_TASK_ROUTER_LOCK_PATH: process.env.NAPCAT_TASK_ROUTER_LOCK_PATH || path.join(toolkitDataRoot, "napcat-mcp", "state", "task-router.lock"),
        CODEX_TOOLKIT_NAPCAT_DATA_ROOT: process.env.CODEX_TOOLKIT_NAPCAT_DATA_ROOT || path.join(toolkitDataRoot, "napcat-mcp"),
        CODEX_TOOLKIT_BROKER_ROOT: process.env.CODEX_TOOLKIT_BROKER_ROOT || brokerRoot,
      },
    },
  } : {}),
  ...(wechatDocsEnabled ? {
    "wechat-docs": {
      path: "/wechat-docs/mcp",
      command: wechatDocsPython,
      args: ["-m", "wechat_docs_mcp.server"],
      cwd: wechatDocsRoot,
      resources: false,
      env: {
        CODEX_MCP_WRAPPER: "1",
        CODEX_MCP_TOOL_NAME: "wechat-docs",
        PYTHONUTF8: "1",
        WECHAT_DOCS_MCP_DATA_ROOT: process.env.WECHAT_DOCS_MCP_DATA_ROOT || path.join(toolkitDataRoot, "wechat-docs-mcp"),
        WECHAT_ENCRYPTED_DB_DIR: process.env.WECHAT_ENCRYPTED_DB_DIR || "",
        ...(process.env.WECHAT_KEY_TOOL ? { WECHAT_KEY_TOOL: process.env.WECHAT_KEY_TOOL } : {}),
        ...(process.env.TENCENT_DOCS_MCP_TOKEN_FILE ? {
          TENCENT_DOCS_MCP_TOKEN_FILE: process.env.TENCENT_DOCS_MCP_TOKEN_FILE,
        } : {}),
        WECHAT_DOCS_MCP_AUTO_POLL: process.env.WECHAT_DOCS_MCP_AUTO_POLL || "1",
        WECHAT_DOCS_MCP_POLL_INTERVAL: process.env.WECHAT_DOCS_MCP_POLL_INTERVAL || "5",
        WECHAT_DOCS_MCP_WAKE_ENABLED: process.env.WECHAT_DOCS_MCP_WAKE_ENABLED || "0",
        WECHAT_DOCS_MCP_WAKE_RETRY_SECONDS: process.env.WECHAT_DOCS_MCP_WAKE_RETRY_SECONDS || "30",
        WECHAT_DOCS_MCP_SOURCE_MACHINE: process.env.WECHAT_DOCS_MCP_SOURCE_MACHINE || "local",
        WECHAT_DOCS_MCP_TARGET_MACHINE: process.env.WECHAT_DOCS_MCP_TARGET_MACHINE || "local",
        CODEX_WAKE_PROXY_RUNTIME_FILE: process.env.CODEX_WAKE_PROXY_RUNTIME_FILE || "",
        CODEX_WAKE_PROXY_TOKEN_FILE: process.env.CODEX_WAKE_PROXY_TOKEN_FILE || "",
      },
    },
  } : {}),
  ...(superswarmEnabled ? {
    superswarm: {
      path: "/superswarm/mcp",
      command: superswarmCoreExe,
      args: ["stdio"],
      cwd: superswarmDataRoot,
      resources: false,
      env: {
        CODEX_MCP_WRAPPER: "1",
        CODEX_MCP_TOOL_NAME: "superswarm",
        SUPERSWARM_DATA_ROOT: superswarmDataRoot,
      },
    },
  } : {}),
  subagent: {
    path: "/subagent/mcp",
    command: nodeCommand,
    args: [path.join(subagentRoot, "src", "index.js")],
    cwd: subagentRoot,
    env: {
      CODEX_MCP_WRAPPER: "1",
      CODEX_MCP_TOOL_NAME: "subagent",
      SUBAGENT_DATA_DIR: process.env.SUBAGENT_DATA_DIR || path.join(toolkitDataRoot, "mcp-subagent"),
      SUBAGENT_CLEANUP_INTERVAL_SEC: "3600",
      SUBAGENT_IDLE_TTL_SEC: "86400",
    },
  },
};

for (const [name, config] of Object.entries(endpoints)) {
  config.startupProbeTimeoutMs = resolveEndpointStartupTimeoutMs(name, {
    env: process.env,
    defaultTimeoutMs: defaultBackendStartupTimeoutMs,
  });
}

function refreshEndpointConfigFromPrivateEnv(name, config) {
  const privateEnv = readPrivateEnvSnapshot() || {};
  const previousStartupProbeTimeoutMs = config.startupProbeTimeoutMs;
  config.startupProbeTimeoutMs = resolveEndpointStartupTimeoutMs(name, {
    env: process.env,
    privateEnv,
    defaultTimeoutMs: defaultBackendStartupTimeoutMs,
  });
  if (name === "wechat-docs") {
    const refreshedRoot = privateEnv.WECHAT_DOCS_MCP_ROOT || config.cwd;
    const refreshedPython = privateEnv.WECHAT_DOCS_MCP_PYTHON || config.command;
    const refreshedDataRoot = privateEnv.WECHAT_DOCS_MCP_DATA_ROOT || config.env.WECHAT_DOCS_MCP_DATA_ROOT;
    config.cwd = refreshedRoot;
    config.command = refreshedPython;
    config.args = ["-m", "wechat_docs_mcp.server"];
    config.env = {
      ...config.env,
      WECHAT_DOCS_MCP_DATA_ROOT: refreshedDataRoot,
      WECHAT_ENCRYPTED_DB_DIR: privateEnv.WECHAT_ENCRYPTED_DB_DIR || config.env.WECHAT_ENCRYPTED_DB_DIR,
      ...(privateEnv.WECHAT_KEY_TOOL ? { WECHAT_KEY_TOOL: privateEnv.WECHAT_KEY_TOOL } : {}),
      ...(privateEnv.TENCENT_DOCS_MCP_TOKEN_FILE ? {
        TENCENT_DOCS_MCP_TOKEN_FILE: privateEnv.TENCENT_DOCS_MCP_TOKEN_FILE,
      } : {}),
      WECHAT_DOCS_MCP_AUTO_POLL: privateEnv.WECHAT_DOCS_MCP_AUTO_POLL || config.env.WECHAT_DOCS_MCP_AUTO_POLL,
      WECHAT_DOCS_MCP_POLL_INTERVAL: privateEnv.WECHAT_DOCS_MCP_POLL_INTERVAL || config.env.WECHAT_DOCS_MCP_POLL_INTERVAL,
      WECHAT_DOCS_MCP_WAKE_ENABLED: privateEnv.WECHAT_DOCS_MCP_WAKE_ENABLED || config.env.WECHAT_DOCS_MCP_WAKE_ENABLED,
      WECHAT_DOCS_MCP_WAKE_RETRY_SECONDS: privateEnv.WECHAT_DOCS_MCP_WAKE_RETRY_SECONDS || config.env.WECHAT_DOCS_MCP_WAKE_RETRY_SECONDS,
      WECHAT_DOCS_MCP_SOURCE_MACHINE: privateEnv.WECHAT_DOCS_MCP_SOURCE_MACHINE || config.env.WECHAT_DOCS_MCP_SOURCE_MACHINE,
      WECHAT_DOCS_MCP_TARGET_MACHINE: privateEnv.WECHAT_DOCS_MCP_TARGET_MACHINE || config.env.WECHAT_DOCS_MCP_TARGET_MACHINE,
      CODEX_WAKE_PROXY_RUNTIME_FILE: privateEnv.CODEX_WAKE_PROXY_RUNTIME_FILE || config.env.CODEX_WAKE_PROXY_RUNTIME_FILE,
      CODEX_WAKE_PROXY_TOKEN_FILE: privateEnv.CODEX_WAKE_PROXY_TOKEN_FILE || config.env.CODEX_WAKE_PROXY_TOKEN_FILE,
    };
    return {
      refreshed: true,
      cwd: refreshedRoot,
      dataRoot: refreshedDataRoot,
      startupProbeTimeoutMs: config.startupProbeTimeoutMs,
    };
  }
  if (name !== "napcat") {
    return {
      refreshed: previousStartupProbeTimeoutMs !== config.startupProbeTimeoutMs,
      startupProbeTimeoutMs: config.startupProbeTimeoutMs,
    };
  }
  const refreshedRoot = privateEnv.NAPCAT_MCP_ROOT || config.cwd;
  const refreshedDataRoot = privateEnv.CODEX_TOOLKIT_NAPCAT_DATA_ROOT || config.env.CODEX_TOOLKIT_NAPCAT_DATA_ROOT;
  config.cwd = refreshedRoot;
  config.args = [path.join(refreshedRoot, "src", "index.mjs")];
  config.env = {
    ...config.env,
    NAPCAT_MCP_BINDING_PATH: privateEnv.NAPCAT_MCP_BINDING_PATH || process.env.NAPCAT_MCP_BINDING_PATH || path.join(refreshedDataRoot, "binding.json"),
    NAPCAT_MCP_STATE_PATH: privateEnv.NAPCAT_MCP_STATE_PATH || process.env.NAPCAT_MCP_STATE_PATH || path.join(refreshedDataRoot, "state", "dedupe.json"),
    NAPCAT_TASK_REGISTRY_PATH: privateEnv.NAPCAT_TASK_REGISTRY_PATH || process.env.NAPCAT_TASK_REGISTRY_PATH || path.join(refreshedDataRoot, "state", "task-registry.json"),
    NAPCAT_TASK_ROUTER_RUNTIME_PATH: privateEnv.NAPCAT_TASK_ROUTER_RUNTIME_PATH || process.env.NAPCAT_TASK_ROUTER_RUNTIME_PATH || path.join(refreshedDataRoot, "state", "task-router-runtime.json"),
    NAPCAT_TASK_ROUTER_LOG_PATH: privateEnv.NAPCAT_TASK_ROUTER_LOG_PATH || process.env.NAPCAT_TASK_ROUTER_LOG_PATH || path.join(refreshedDataRoot, "state", "task-router.jsonl"),
    NAPCAT_TASK_ROUTER_STOP_PATH: privateEnv.NAPCAT_TASK_ROUTER_STOP_PATH || process.env.NAPCAT_TASK_ROUTER_STOP_PATH || path.join(refreshedDataRoot, "state", "task-router.stop"),
    NAPCAT_TASK_ROUTER_LOCK_PATH: privateEnv.NAPCAT_TASK_ROUTER_LOCK_PATH || process.env.NAPCAT_TASK_ROUTER_LOCK_PATH || path.join(refreshedDataRoot, "state", "task-router.lock"),
    CODEX_TOOLKIT_NAPCAT_DATA_ROOT: refreshedDataRoot,
    CODEX_TOOLKIT_BROKER_ROOT: privateEnv.CODEX_TOOLKIT_BROKER_ROOT || config.env.CODEX_TOOLKIT_BROKER_ROOT,
  };
  return {
    refreshed: true,
    cwd: refreshedRoot,
    dataRoot: refreshedDataRoot,
    startupProbeTimeoutMs: config.startupProbeTimeoutMs,
  };
}

function log(message, details = undefined) {
  const entry = {
    ts: new Date().toISOString(),
    message,
    ...(details === undefined ? {} : { details }),
  };
  const line = `${JSON.stringify(entry)}\n`;
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, line, "utf8");
  console.error(`[codex-mcp-broker] ${message}`);
}

function writeState(brokers) {
  const state = {
    pid: process.pid,
    host,
    port,
    updatedAt: new Date().toISOString(),
    endpoints: Object.fromEntries(
      Object.entries(brokers).map(([name, broker]) => [name, broker.status()]),
    ),
  };
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function normalizeMcpAcceptHeader(req) {
  const current = String(req.headers.accept || "");
  const required = ["application/json", "text/event-stream"];
  const merged = current
    ? [...new Set([...current.split(",").map((item) => item.trim()).filter(Boolean), ...required])].join(", ")
    : required.join(", ");
  req.headers.accept = merged;
  const raw = Array.isArray(req.rawHeaders) ? [...req.rawHeaders] : [];
  let found = false;
  for (let i = 0; i < raw.length; i += 2) {
    if (String(raw[i]).toLowerCase() === "accept") {
      raw[i + 1] = merged;
      found = true;
    }
  }
  if (!found) {
    raw.push("accept", merged);
  }
  req.rawHeaders = raw;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function ensureDefaultContentType(res) {
  if (res.__codexMcpContentTypePatched) return;
  res.__codexMcpContentTypePatched = true;

  const setDefaultContentType = (chunk = undefined) => {
    if (!res.headersSent && !res.hasHeader("content-type")) {
      const hasBody = chunk !== undefined && chunk !== null && Buffer.byteLength(Buffer.isBuffer(chunk) ? chunk : String(chunk)) > 0;
      res.setHeader("content-type", hasBody ? "application/json" : "text/plain; charset=utf-8");
    }
    if (!res.headersSent && !res.hasHeader("content-length")) {
      const hasBody = chunk !== undefined && chunk !== null && Buffer.byteLength(Buffer.isBuffer(chunk) ? chunk : String(chunk)) > 0;
      if (!hasBody) {
        res.setHeader("content-length", "0");
      }
    }
  };

  const originalWriteHead = res.writeHead.bind(res);
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  const originalFlushHeaders = typeof res.flushHeaders === "function" ? res.flushHeaders.bind(res) : undefined;

  res.writeHead = (statusCode, statusMessageOrHeaders, headersMaybe) => {
    let statusMessage = statusMessageOrHeaders;
    let headers = headersMaybe;
    if (typeof statusMessageOrHeaders === "object" && statusMessageOrHeaders !== null) {
      statusMessage = undefined;
      headers = statusMessageOrHeaders;
    }
    const nextHeaders = { ...(headers || {}) };
    for (const key of Object.keys(nextHeaders)) {
      if (
        key.toLowerCase() === "content-type"
        && (statusCode === 200 || statusCode === 202)
        && String(nextHeaders[key]).toLowerCase().startsWith("text/plain")
      ) {
        nextHeaders[key] = "application/json";
      }
    }
    const hasContentType = Object.keys(nextHeaders).some((key) => key.toLowerCase() === "content-type")
      || res.hasHeader("content-type");
    if (!hasContentType) {
      nextHeaders["content-type"] = "application/json";
    }
    return statusMessage === undefined
      ? originalWriteHead(statusCode, nextHeaders)
      : originalWriteHead(statusCode, statusMessage, nextHeaders);
  };

  res.write = (...args) => {
    setDefaultContentType(args[0]);
    return originalWrite(...args);
  };

  res.end = (...args) => {
    const hasBody = args[0] !== undefined && args[0] !== null && Buffer.byteLength(Buffer.isBuffer(args[0]) ? args[0] : String(args[0])) > 0;
    if (!hasBody && (res.statusCode === 200 || res.statusCode === 202)) {
      const body = JSON.stringify({ ok: true });
      if (!res.headersSent) {
        res.setHeader("content-type", "application/json");
        res.setHeader("content-length", Buffer.byteLength(body));
      }
      return originalEnd(body);
    }
    setDefaultContentType(args[0]);
    return originalEnd(...args);
  };

  if (originalFlushHeaders) {
    res.flushHeaders = (...args) => {
      setDefaultContentType();
      return originalFlushHeaders(...args);
    };
  }
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(createBrokerRequestTimeoutError(
        `${label} timed out after ${timeoutMs}ms`,
        { timeout: timeoutMs },
      ));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function killProcessTree(pid, reason) {
  if (!pid || process.platform !== "win32") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (error, stdout, stderr) => {
      log("kill process tree", {
        pid,
        reason,
        ok: !error,
        exitCode: error?.code ?? 0,
        stdout: stdout?.trim(),
        stderr: stderr?.trim(),
      });
      resolve();
    });
  });
}

function isMethodNotFound(error) {
  return error?.message?.includes("MCP error -32601") || error?.code === -32601;
}

function getToolArguments(params) {
  return params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
}

function hasConversationId(args) {
  return typeof args.conversationId === "string" && args.conversationId.trim().length > 0;
}

function hasTaskId(args) {
  return typeof args.taskId === "string" && args.taskId.trim().length > 0;
}

function isConversationBatchExport(args, action) {
  if (action !== "export") return false;
  if (args.exportBatch === true) return true;
  return Array.isArray(args.dataChains) || Array.isArray(args.workspaces);
}

function toolError(text) {
  return {
    isError: true,
    content: [{ type: "text", text }],
  };
}

function validateMemoryStoreToolCall(params) {
  const toolName = params?.name;
  const args = getToolArguments(params);

  const action = typeof args.action === "string" ? args.action : undefined;
  const isBackgroundStatusRead =
    hasTaskId(args) && (
      toolName === "conversation_golden_extract" ||
      toolName === "stage_guard" ||
      (toolName === "record_manage" && action === "task_status")
    );

  if (isBackgroundStatusRead) {
    return null;
  }

  const requiresConversationId =
    (toolName === "conversation_read_original" && action !== "list" && !isConversationBatchExport(args, action)) ||
    toolName === "conversation_golden_extract" ||
    (toolName === "record_manage" && action === "update") ||
    toolName === "stage_guard";

  if (requiresConversationId && !hasConversationId(args)) {
    return [
      "Codex MCP broker blocked this memory-store call.",
      "The Codex HTTP backend is shared across sessions, so current-conversation inference is unsafe here.",
      `Tool ${toolName} requires an explicit conversationId. chain/dataChain/modelChain cannot safely infer the current conversation.`,
      'Use conversation_read_original(action="list", dataChain="codex", query="...") to locate the id first.',
    ].join(" ");
  }

  if (toolName === "record_manage" && (action === "batch_update" || action === "batch_delete")) {
    return [
      "Codex MCP broker blocked record_manage batch operation.",
      "Batch record operations are global in the shared backend and can cross conversation boundaries.",
      "Use record_manage(action=\"update\", dataChain=\"codex\", modelChain=\"codex\", conversationId=\"...\") for one conversation.",
    ].join(" ");
  }

  if (toolName === "record_manage" && action === "delete" && !hasConversationId(args)) {
    return [
      "Codex MCP broker blocked record_manage delete without conversationId.",
      "Deleting without a conversationId is global in the shared backend.",
    ].join(" ");
  }

  return null;
}

function validateToolCall(endpoint, params) {
  if (endpoint !== "memory-store") {
    return null;
  }
  return validateMemoryStoreToolCall(params);
}

class BackendManager {
  constructor(name, config) {
    this.name = name;
    this.config = config;
    this.client = null;
    this.transport = null;
    this.connecting = null;
    this.generation = 0;
    this.lastError = null;
    this.lastStartedAt = null;
    this.lastActivityAt = null;
    this.lastPid = null;
  }

  status() {
    const connected = Boolean(this.client);
    return {
      generation: this.generation,
      connected,
      pid: connected ? this.lastPid : null,
      lastPid: this.lastPid,
      lastStartedAt: this.lastStartedAt,
      lastActivityAt: this.lastActivityAt,
      lastError: this.lastError,
    };
  }

  async ensureConnected(options = {}) {
    if (this.client) {
      return this.client;
    }
    if (this.connecting) {
      return this.connecting;
    }

    this.connecting = this.connect(options.connectTimeoutMs).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async connect(connectTimeoutMs) {
    const env = {
      ...process.env,
      ...this.config.env,
      CODEX_MCP_BROKER: "1",
      CODEX_MCP_BROKER_PID: String(process.pid),
    };
    const client = new Client({ name: `codex-http-broker-${this.name}`, version: "0.1.0" });
    const transport = new StdioClientTransport({
      command: this.config.command,
      args: this.config.args,
      cwd: this.config.cwd,
      env,
      stderr: "pipe",
    });

    const stderrChunks = [];
    transport.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderrChunks.push(text);
      while (stderrChunks.join("").length > 8000) {
        stderrChunks.shift();
      }
    });

    let connectionGeneration = null;
    transport.onclose = () => {
      const closedPid = transport.pid ?? null;
      const isCurrentTransport = this.transport === transport;
      if (isCurrentTransport) {
        this.lastError = null;
        this.client = null;
        this.transport = null;
      }
      log("backend closed", {
        endpoint: this.name,
        generation: connectionGeneration,
        pid: closedPid,
        stale: !isCurrentTransport,
      });
    };
    transport.onerror = (error) => {
      this.lastError = error.message;
      log("backend transport error", { endpoint: this.name, error: error.message });
    };

    try {
      await withTimeout(
        client.connect(transport),
        Number(connectTimeoutMs || requestTimeoutMs),
        `${this.name} connect`,
      );
    } catch (error) {
      this.lastError = error.message;
      const failedPid = transport.pid ?? null;
      const backendStderr = stderrChunks.join("").trim().slice(-8000);
      log("backend connect failed", {
        endpoint: this.name,
        error: error.message,
        pid: failedPid,
        ...(backendStderr ? { backendStderr } : {}),
      });
      void (async () => {
        await client.close().catch((closeError) => {
          log("backend close after connect failure failed", {
            endpoint: this.name,
            error: closeError.message,
          });
        });
        if (failedPid) {
          await killProcessTree(failedPid, `${this.name} backend connect failure`);
        }
      })();
      throw error;
    }
    this.client = client;
    this.transport = transport;
    this.generation += 1;
    connectionGeneration = this.generation;
    this.lastStartedAt = new Date().toISOString();
    this.lastActivityAt = this.lastStartedAt;
    this.lastPid = transport.pid;
    this.lastError = null;
    log("backend connected", {
      endpoint: this.name,
      generation: this.generation,
      pid: this.lastPid,
      command: this.config.command,
      args: this.config.args,
    });
    return client;
  }

  async request(request, resultSchema, options = {}) {
    const timeoutMs = Number(options.timeoutMs || requestTimeoutMs);
    const deadlineAtMs = Number.isFinite(options.deadlineAtMs)
      ? options.deadlineAtMs
      : Date.now() + timeoutMs;
    const connectBudgetMs = remainingBudgetMs(deadlineAtMs);
    if (connectBudgetMs <= 0) {
      throw createBrokerRequestTimeoutError(
        `${this.name} request deadline expired before backend connection`,
        { timeout: timeoutMs },
      );
    }
    const client = await this.ensureConnected({ connectTimeoutMs: connectBudgetMs });
    this.lastActivityAt = new Date().toISOString();
    const requestBudgetMs = remainingBudgetMs(deadlineAtMs);
    if (requestBudgetMs <= 0) {
      throw createBrokerRequestTimeoutError(
        `${this.name} request deadline expired after backend connection`,
        { timeout: timeoutMs },
      );
    }
    try {
      return await client.request(
        request,
        resultSchema,
        createBackendRequestOptions(requestBudgetMs, options.signal),
      );
    } catch (error) {
      this.lastError = error.message;
      const fatalTransportError = isFatalBackendTransportError(error);
      log("backend request failed", {
        endpoint: this.name,
        method: request.method,
        error: error.message,
        fatalTransportError,
      });
      if (fatalTransportError || options.closeOnError !== false) {
        await this.close();
      }
      throw error;
    }
  }

  async close() {
    const client = this.client;
    const pid = this.lastPid;
    this.client = null;
    this.transport = null;
    if (client) {
      await client.close().catch((error) => {
        log("backend close failed", { endpoint: this.name, error: error.message });
      });
    }
    await killProcessTree(pid, `${this.name} backend close`);
  }
}

class EndpointBroker {
  constructor(name, config) {
    this.name = name;
    this.config = config;
    this.backend = new BackendManager(name, config);
    this.sessions = new Map();
    this.cachedToolsList = Array.isArray(config.toolsListFallback)
      ? { tools: config.toolsListFallback }
      : null;
    this.cachedToolsListAt = this.cachedToolsList ? "static-fallback" : null;
    this.consecutiveToolsListFailures = 0;
    this.activeToolCalls = 0;
    this.inFlight = 0;
    this.reloading = false;
    this.reloadCount = 0;
    this.lastReloadAt = null;
  }

  status() {
    const sessions = Array.from(this.sessions.entries()).map(([sessionId, session]) => ({
      sessionId,
      createdAt: session.createdAt,
      lastSeenAt: session.lastSeenAt,
    }));
    return {
      path: this.config.path,
      sessions: this.sessions.size,
      sessionIdleMs,
      oldestSessionAt: sessions.map((session) => session.createdAt).sort()[0] ?? null,
      newestSessionSeenAt: sessions.map((session) => session.lastSeenAt).sort().at(-1) ?? null,
      startupProbeTimeoutMs: this.config.startupProbeTimeoutMs,
      toolsListCacheAt: this.cachedToolsListAt,
      consecutiveToolsListFailures: this.consecutiveToolsListFailures,
      activeToolCalls: this.activeToolCalls,
      inFlight: this.inFlight,
      reloading: this.reloading,
      reloadCount: this.reloadCount,
      lastReloadAt: this.lastReloadAt,
      backend: this.backend.status(),
    };
  }

  async probeBackend(options = {}) {
    const connectedProbeTimeoutMs = normalizeBackendStartupTimeoutMs(
      options.timeoutMs,
      DEFAULT_BACKEND_STARTUP_TIMEOUT_MS,
    );
    const startupProbeTimeoutMs = normalizeBackendStartupTimeoutMs(
      options.startupTimeoutMs,
      this.config.startupProbeTimeoutMs,
    );
    let timeoutMs = this.backend.status().connected ? connectedProbeTimeoutMs : startupProbeTimeoutMs;
    const request = (requestTimeoutMs) => this.backend.request(
      { method: "tools/list", params: {} },
      ListToolsResultSchema,
      { closeOnError: true, timeoutMs: requestTimeoutMs },
    );
    try {
      const result = await request(timeoutMs);
      return {
        healthy: true,
        toolCount: result.tools.length,
        recovered: false,
        probeTimeoutMs: timeoutMs,
        startupProbeTimeoutMs,
        backend: this.backend.status(),
      };
    } catch (error) {
      if (!isFatalBackendTransportError(error)) throw error;
      timeoutMs = startupProbeTimeoutMs;
      const result = await request(timeoutMs);
      return {
        healthy: true,
        toolCount: result.tools.length,
        recovered: true,
        probeTimeoutMs: timeoutMs,
        startupProbeTimeoutMs,
        backend: this.backend.status(),
      };
    }
  }

  createServer() {
    const server = new Server(
      { name: `codex-http-broker-${this.name}`, version: "0.1.0" },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: { listChanged: true, subscribe: false },
        },
      },
    );

    const forward = (schema, resultSchema) => {
      server.setRequestHandler(schema, async (request) => {
        return this.backend.request(
          {
            method: request.method,
            params: request.params,
          },
          resultSchema,
          { closeOnError: false },
        );
      });
    };

    const forwardOptionalList = (schema, resultSchema, emptyResult) => {
      server.setRequestHandler(schema, async (request) => {
        if (this.config.resources === false) {
          log("optional method skipped", {
            endpoint: this.name,
            method: request.method,
          });
          return emptyResult;
        }
        try {
          return await this.backend.request(
            {
              method: request.method,
              params: request.params,
            },
            resultSchema,
          );
        } catch (error) {
          if (isMethodNotFound(error)) {
            log("optional method unsupported", {
              endpoint: this.name,
              method: request.method,
            });
            return emptyResult;
          }
          throw error;
        }
      });
    };

    server.setRequestHandler(ListToolsRequestSchema, async (request) => {
      try {
        const result = await this.backend.request(
          {
            method: request.method,
            params: request.params,
          },
          ListToolsResultSchema,
          {
            closeOnError: this.config.resetBackendOnToolsListError === true,
            connectTimeoutMs: this.config.toolsListConnectTimeoutMs,
            timeoutMs: this.config.toolsListTimeoutMs,
          },
        );
        if (this.config.cacheToolsList === true) {
          this.cachedToolsList = result;
          this.cachedToolsListAt = new Date().toISOString();
        }
        this.consecutiveToolsListFailures = 0;
        return result;
      } catch (error) {
        this.consecutiveToolsListFailures += 1;
        const shouldReset = shouldResetBackendAfterToolsListFailure({
          failureCount: this.consecutiveToolsListFailures,
          threshold: this.config.resetBackendAfterToolsListFailures,
          activeToolCalls: this.activeToolCalls,
        });
        if (shouldReset && this.backend.status().connected) {
          log("tools/list recovery threshold reached", {
            endpoint: this.name,
            consecutiveFailures: this.consecutiveToolsListFailures,
            activeToolCalls: this.activeToolCalls,
          });
          await this.backend.close();
        }
        if (this.cachedToolsList) {
          log("tools/list fallback used", {
            endpoint: this.name,
            error: error.message,
            cachedAt: this.cachedToolsListAt,
          });
          return this.cachedToolsList;
        }
        throw error;
      }
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const validationError = validateToolCall(this.name, request.params);
      if (validationError) {
        log("tool call blocked", {
          endpoint: this.name,
          tool: request.params?.name,
          error: validationError,
        });
        return toolError(validationError);
      }
      const args = request.params?.arguments || {};
      const budget = resolveToolCallBudget(args, { requestTimeoutMs, waitTimeoutCapMs });
      this.activeToolCalls += 1;
      try {
        return await this.backend.request(
          {
            method: request.method,
            params: attachBrokerRequestMeta(request.params, budget),
          },
          CallToolResultSchema,
          {
            closeOnError: false,
            timeoutMs: budget.timeoutMs,
            deadlineAtMs: budget.deadlineAtMs,
            signal: extra.signal,
          },
        );
      } catch (error) {
        if (extra.signal.aborted) {
          log("frontend caller cancelled tool call", {
            endpoint: this.name,
            tool: request.params?.name,
            requestId: extra.requestId,
          });
          throw error;
        }
        if (isRequestTimeoutError(error)) {
          return createBrokerBackendTimeoutResult({
            endpoint: this.name,
            toolName: request.params?.name,
            budget,
            backendStatus: ((status) => ({
              generation: status.generation,
              connected: status.connected,
              pid: status.pid,
              lastActivityAt: status.lastActivityAt,
            }))(this.backend.status()),
          });
        }
        throw error;
      } finally {
        this.activeToolCalls = Math.max(0, this.activeToolCalls - 1);
      }
    });
    forwardOptionalList(ListResourcesRequestSchema, ListResourcesResultSchema, { resources: [] });
    forward(ReadResourceRequestSchema, ReadResourceResultSchema);
    forwardOptionalList(ListResourceTemplatesRequestSchema, ListResourceTemplatesResultSchema, { resourceTemplates: [] });
    return server;
  }

  async createSession() {
    let sessionEntry;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        if (sessionEntry) {
          this.sessions.set(sessionId, sessionEntry);
          log("frontend session created", { endpoint: this.name, sessionId });
        }
      },
    });
    const server = this.createServer();
    await server.connect(transport);
    const now = new Date().toISOString();
    sessionEntry = { server, transport, createdAt: now, lastSeenAt: now };
    transport.onclose = () => {
      if (transport.sessionId) {
        this.sessions.delete(transport.sessionId);
      }
    };
    return sessionEntry;
  }

  async handle(req, res, parsedBody) {
    if (this.reloading) {
      sendJson(res, 503, { error: `MCP backend ${this.name} is reloading; retry this request.` });
      return;
    }
    const tracksBackendWork = shouldTrackBackendWork(req.method);
    if (tracksBackendWork) this.inFlight += 1;
    try {
    const sessionId = req.headers["mcp-session-id"];
    if (typeof sessionId === "string" && this.sessions.has(sessionId)) {
      const session = this.sessions.get(sessionId);
      session.lastSeenAt = new Date().toISOString();
      await session.transport.handleRequest(req, res, parsedBody);
      if (req.method === "DELETE") {
        this.sessions.delete(sessionId);
        log("frontend session deleted", { endpoint: this.name, sessionId });
      }
      return;
    }

    const isInitialize = isInitializeRequest(parsedBody);
    if (req.method === "POST" && isInitialize) {
      const session = await this.createSession();
      await session.transport.handleRequest(req, res, parsedBody);
      return;
    }

    sendJson(res, sessionId ? 404 : 400, { error: "Missing or invalid MCP session. Send initialize first." });
    } finally {
      if (tracksBackendWork) this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }

  async reloadBackend(options = {}) {
    if (this.reloading) throw new Error(`MCP backend ${this.name} is already reloading`);
    this.reloading = true;
    const timeoutMs = Math.max(1000, Math.min(Number(options.timeoutMs || 30000), 300000));
    const deadline = Date.now() + timeoutMs;
    try {
      while (this.inFlight > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (this.inFlight > 0) {
        throw new Error(`Timed out waiting for ${this.inFlight} in-flight ${this.name} request(s)`);
      }
      const before = this.backend.status();
      const configRefresh = refreshEndpointConfigFromPrivateEnv(this.name, this.config);
      await this.backend.close();
      this.reloadCount += 1;
      this.lastReloadAt = new Date().toISOString();
      log("backend reloaded", { endpoint: this.name, reloadCount: this.reloadCount, before });
      return {
        endpoint: this.name,
        before,
        after: this.backend.status(),
        configRefresh,
        reloadCount: this.reloadCount,
        reloadedAt: this.lastReloadAt,
      };
    } finally {
      this.reloading = false;
    }
  }

  async cleanupIdleSessions(nowMs = Date.now()) {
    const stale = [];
    for (const [sessionId, session] of this.sessions.entries()) {
      const lastSeenMs = Date.parse(session.lastSeenAt);
      if (Number.isFinite(lastSeenMs) && nowMs - lastSeenMs > sessionIdleMs) {
        stale.push([sessionId, session]);
      }
    }
    for (const [sessionId, session] of stale) {
      this.sessions.delete(sessionId);
      await session.transport.close().catch((error) => {
        log("frontend session close failed", { endpoint: this.name, sessionId, error: error.message });
      });
      log("frontend idle session removed", { endpoint: this.name, sessionId });
    }
  }

  async close() {
    const sessions = Array.from(this.sessions.entries());
    this.sessions.clear();
    await Promise.all(
      sessions.map(([sessionId, session]) =>
        session.transport.close().catch((error) => {
          log("frontend session close failed", { endpoint: this.name, sessionId, error: error.message });
        }),
      ),
    );
    await this.backend.close();
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("error", reject);
    req.on("end", () => {
      if (!chunks.length) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
  });
}

const brokers = Object.fromEntries(
  Object.entries(endpoints).map(([name, config]) => [name, new EndpointBroker(name, config)]),
);

function writeStateBestEffort(reason) {
  try {
    writeState(brokers);
  } catch (error) {
    log("broker state write failed", { reason, error: error.message });
  }
}

setInterval(() => {
  Promise.all(Object.values(brokers).map((broker) => broker.cleanupIdleSessions()))
    .then(() => writeState(brokers))
    .catch((error) => log("idle session cleanup failed", { error: error.message }));
}, Math.min(sessionIdleMs, 10 * 60 * 1000)).unref();

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === "/__control/reload-backend") {
      if (!brokerControlToken) {
        sendJson(res, 404, { error: "Broker control endpoint is disabled" });
        return;
      }
      const remoteAddress = String(req.socket.remoteAddress || "");
      if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddress)) {
        sendJson(res, 403, { error: "Broker control endpoint is loopback-only" });
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      if (String(req.headers.authorization || "") !== `Bearer ${brokerControlToken}`) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      let input;
      try {
        input = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON request body" });
        return;
      }
      const endpoint = String(input?.endpoint || "");
      const broker = brokers[endpoint];
      if (!broker) {
        sendJson(res, 400, { error: "Unknown or disabled backend endpoint" });
        return;
      }
      const result = await broker.reloadBackend({ timeoutMs: input?.timeoutMs });
      writeState(brokers);
      sendJson(res, 200, { ok: true, brokerPid: process.pid, ...result });
      return;
    }
    const requestUrl = new URL(req.url || "/", `http://${host}:${port}`);
    if (requestUrl.pathname === "/health") {
      writeState(brokers);
      const endpointName = requestUrl.searchParams.get("endpoint");
      const deep = requestUrl.searchParams.get("deep") === "1";
      if (!deep) {
        sendJson(res, 200, { ok: true, healthy: true, pid: process.pid, endpoints: Object.keys(endpoints) });
        return;
      }
      const remoteAddress = String(req.socket.remoteAddress || "");
      if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddress)) {
        sendJson(res, 403, { ok: false, healthy: false, error: "Deep health is loopback-only" });
        return;
      }
      const broker = endpointName ? brokers[endpointName] : null;
      if (!broker) {
        sendJson(res, 400, { ok: false, healthy: false, error: "Deep health requires a known endpoint" });
        return;
      }
      try {
        const probe = await broker.probeBackend();
        writeState(brokers);
        sendJson(res, 200, { ok: true, healthy: true, pid: process.pid, endpoint: endpointName, ...probe });
      } catch (error) {
        writeState(brokers);
        sendJson(res, 200, {
          ok: false,
          healthy: false,
          pid: process.pid,
          endpoint: endpointName,
          error: error.message,
          startupProbeTimeoutMs: broker.config.startupProbeTimeoutMs,
          backend: broker.backend.status(),
        });
      }
      return;
    }

    const broker = Object.values(brokers).find((candidate) => req.url?.startsWith(candidate.config.path));
    if (!broker) {
      sendJson(res, 404, { error: "Unknown MCP endpoint" });
      return;
    }

    if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    normalizeMcpAcceptHeader(req);
    ensureDefaultContentType(res);
    let parsedBody;
    try {
      parsedBody = req.method === "POST" ? await readJsonBody(req) : undefined;
    } catch (error) {
      log("request json parse failed", { url: req.url, method: req.method, error: error.message });
      sendJson(res, 400, { error: "Invalid JSON request body" });
      return;
    }
    await broker.handle(req, res, parsedBody);
    writeState(brokers);
  } catch (error) {
    log("request failed", { url: req.url, method: req.method, error: error.message });
    if (res.writableEnded || res.destroyed) {
      return;
    }
    if (res.headersSent) {
      res.end();
      return;
    }
    sendJson(res, 500, { error: error.message });
  }
});

let isShuttingDown = false;

async function shutdown(signal) {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  log("shutting down", { signal });
  try {
    await Promise.all(Object.values(brokers).map((broker) => broker.close()));
  } finally {
    writeStateBestEffort(`shutdown:${signal}`);
  }
  server.close(() => {
    writeStateBestEffort(`server-close:${signal}`);
    process.exit(0);
  });
  setTimeout(() => {
    writeStateBestEffort(`shutdown-timeout:${signal}`);
    process.exit(1);
  }, 5000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGBREAK", () => shutdown("SIGBREAK"));
process.on("beforeExit", () => writeStateBestEffort("beforeExit"));

server.listen(port, host, () => {
  log("broker listening", { host, port, pid: process.pid });
  writeState(brokers);
});
