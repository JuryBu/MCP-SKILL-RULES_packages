#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CALLER_ID = "local-event-cli";
const MAX_JSON_FILE_BYTES = 1_048_576;

const USAGE_TEXT = [
  "用法: node scripts/emit-event.mjs --topic <主题> [选项]",
  "",
  "必选参数:",
  "  --topic <string>            自定义事件主题 (如 training.epoch)",
  "",
  "事件选项:",
  "  --title <string>            事件标题 (默认同 topic)",
  "  --summary <string>          事件摘要",
  "  --payload <json>            事件负载 JSON 对象",
  "  --payload-file <path>       从 JSON 文件读取事件负载对象",
  "  --event-id <string>         自定义事件去重 ID",
  "  --trace-id <string>         因果链追踪 ID",
  "  --hop-count <int>           因果链跳数 (非负整数，服务端上限 4)",
  "",
  "连接与身份选项 (不传则自动从环境变量发现):",
  "  --connection-file <path>    连接配置 JSON (或 env: COMMUNICATION_CORE_EMIT_CONNECTION)",
  "  --config <path>             门面注册表 / 连接配置 / 核心配置 JSON",
  "  --endpoint-file <path>      覆盖实时端点文件 active.endpoint.json",
  "  --url <http://127.0.0.1..>  覆盖本机回环 MCP URL",
  "  --token <string>            覆盖 Bearer 令牌",
  "  --caller-id <string>        调用对话 ID (共享连接默认 local-event-cli)",
  "  --caller-host <string>      覆盖 caller.host",
  "  --caller-machine <string>   覆盖 caller.machine_id",
  "  --caller-surface <string>   覆盖 caller.surface",
  "  --timeout-ms <int>          请求超时毫秒 (默认 15000)",
  "  -h, --help                  显示帮助",
].join("\n");

const VALUE_FLAGS = new Map([
  ["--topic", "topic"],
  ["--title", "title"],
  ["--summary", "summary"],
  ["--payload", "payload"],
  ["--payload-file", "payloadFile"],
  ["--event-id", "eventId"],
  ["--trace-id", "traceId"],
  ["--hop-count", "hopCount"],
  ["--config", "configPath"],
  ["--connection-file", "connectionFile"],
  ["--endpoint-file", "endpointFile"],
  ["--caller-id", "callerId"],
  ["--caller-host", "callerHost"],
  ["--caller-machine", "callerMachine"],
  ["--caller-surface", "callerSurface"],
  ["--url", "url"],
  ["--token", "token"],
  ["--timeout-ms", "timeoutMs"],
]);

export function parseCliArgs(argv = process.argv.slice(2)) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      parsed.help = true;
      continue;
    }
    let flag = token;
    let inlineValue;
    const eqIdx = token.indexOf("=");
    if (token.startsWith("--") && eqIdx !== -1) {
      flag = token.slice(0, eqIdx);
      inlineValue = token.slice(eqIdx + 1);
    }
    const key = VALUE_FLAGS.get(flag);
    if (!key) {
      throw new Error(`未知参数: ${token}`);
    }
    if (Object.hasOwn(parsed, key)) {
      throw new Error(`参数重复: ${flag}`);
    }
    let value;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      if (i + 1 >= argv.length) {
        throw new Error(`参数缺少值: ${flag}`);
      }
      value = argv[i + 1];
      i += 1;
    }
    parsed[key] = value;
  }

  if (parsed.help) return parsed;

  if (parsed.payload !== undefined && parsed.payloadFile !== undefined) {
    throw new Error("--payload 与 --payload-file 不能同时使用");
  }
  if (parsed.hopCount !== undefined) {
    if (!/^\d+$/.test(parsed.hopCount)) {
      throw new Error("--hop-count 必须是非负整数");
    }
    const n = Number(parsed.hopCount);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new Error("--hop-count 超出安全整数范围");
    }
    parsed.hopCount = n;
  }
  if (parsed.timeoutMs !== undefined) {
    if (!/^\d+$/.test(parsed.timeoutMs)) {
      throw new Error("--timeout-ms 必须是正整数");
    }
    const ms = Number(parsed.timeoutMs);
    if (!Number.isSafeInteger(ms) || ms < 100 || ms > 60_000) {
      throw new Error("--timeout-ms 必须在 100~60000 之间");
    }
    parsed.timeoutMs = ms;
  }
  return parsed;
}

async function readJsonFile(filePath, maxBytes = MAX_JSON_FILE_BYTES) {
  const absPath = resolve(filePath);
  const raw = await readFile(absPath, "utf8");
  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    throw new Error(`配置文件超出大小限制: ${absPath}`);
  }
  return {
    path: absPath,
    value: JSON.parse(raw.replace(/^\uFEFF/, "")),
  };
}

function validateLoopbackMcpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("缺少有效的本机 MCP 服务 URL");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`无效的服务 URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(parsed.hostname)) {
    throw new Error("仅允许连接本机回环地址 (127.0.0.1 / localhost)");
  }
  if (parsed.username || parsed.password || parsed.port === "0") {
    throw new Error("服务 URL 包含非法凭据或端口");
  }
  return parsed.href;
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parsePayloadObject(rawText, label) {
  let parsed;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`${label} 不是合法的 JSON`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  return parsed;
}

function scoreConnectionCandidate(connection, filePath) {
  const lowerPath = String(filePath ?? "").toLowerCase();
  const base = basename(lowerPath);
  const hasScope = Boolean(connection.caller_scope);
  let score = 0;
  if (base.includes("authorized-antigravity-host") || lowerPath.includes("authorized-antigravity-host")) {
    score += 100;
  }
  if (hasScope && connection.caller_scope?.host === "antigravity") {
    score += 50;
  } else if (hasScope) {
    score += 30;
  }
  if (connection.identity?.host === "antigravity") {
    score += 10;
  }
  return score;
}

function resolveRelativePath(baseFile, targetPath) {
  if (typeof targetPath !== "string" || !targetPath.trim()) return null;
  return isAbsolute(targetPath) ? targetPath : resolve(dirname(baseFile), targetPath);
}

async function selectConnectionFromRegistry(registryPath, registryValue) {
  if (!registryValue || !Array.isArray(registryValue.connections) || registryValue.connections.length === 0) {
    throw new Error(`门面注册表为空或格式无效: ${registryPath}`);
  }
  const candidates = [];
  const errors = [];
  for (const item of registryValue.connections) {
    const connPath = resolveRelativePath(registryPath, item?.connection_file);
    if (!connPath) continue;
    try {
      const { value: conn } = await readJsonFile(connPath, 65_536);
      if (!conn || typeof conn !== "object" || typeof conn.token !== "string" || !conn.token.trim()) {
        continue;
      }
      candidates.push({
        connection: conn,
        connectionPath: connPath,
        score: scoreConnectionCandidate(conn, connPath),
      });
    } catch (error) {
      errors.push(`${connPath}: ${error.message}`);
    }
  }
  if (candidates.length === 0) {
    throw new Error(`未能从注册表加载任何可用连接 (${registryPath})${errors.length ? `: ${errors[0]}` : ""}`);
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0];
}

function selectPrincipalFromCoreConfig(configPath, configValue) {
  const principals = Array.isArray(configValue?.principals) ? configValue.principals : [];
  if (principals.length === 0) {
    throw new Error(`配置文件中未找到可用的 principals: ${configPath}`);
  }
  const scored = principals
    .filter(p => p && typeof p.token === "string" && p.token.trim() && p.identity)
    .map(p => ({
      principal: p,
      score: scoreConnectionCandidate(p, p.id),
    }));
  if (scored.length === 0) {
    throw new Error(`配置文件中没有包含有效 token 的 principal: ${configPath}`);
  }
  scored.sort((a, b) => b.score - a.score);
  const chosen = scored[0].principal;
  return {
    connection: {
      identity: chosen.identity,
      ...(chosen.caller_scope ? { caller_scope: chosen.caller_scope } : {}),
      token: chosen.token,
      endpoint_file: configValue.endpoint_file,
    },
    connectionPath: configPath,
  };
}

function buildCallerFromConnection(connection, overrides = {}) {
  const scope = connection?.caller_scope;
  const identity = connection?.identity;
  const hasScope = Boolean(scope) || identity?.conversation_id === "*";

  const machineId = overrides.callerMachine ?? scope?.machine_id ?? identity?.machine_id;
  const host = overrides.callerHost ?? scope?.host ?? identity?.host ?? "antigravity";
  const surface = overrides.callerSurface ?? scope?.surface ?? identity?.surface ?? "desktop";
  const conversationId = overrides.callerId
    ?? (hasScope ? DEFAULT_CALLER_ID : (identity?.conversation_id && identity.conversation_id !== "*" ? identity.conversation_id : DEFAULT_CALLER_ID));

  if (!conversationId || conversationId === "*") {
    throw new Error("caller.conversation_id 必须是具体对话或发射者 ID，不能为 *");
  }

  return {
    caller: {
      ...(machineId ? { machine_id: machineId } : {}),
      host,
      surface,
      conversation_id: conversationId,
    },
    sharedFacade: hasScope,
  };
}

async function discoverDefaultRegistryFromLocalConfig(env = process.env) {
  const home = env.USERPROFILE || env.HOME || homedir();
  if (!home) return null;
  const mcpConfigCandidates = [
    join(home, ".gemini", "config", "mcp_config.json"),
    join(home, ".gemini", "antigravity", "mcp_config.json"),
  ];
  for (const candidate of mcpConfigCandidates) {
    try {
      const { value } = await readJsonFile(candidate, 131_072);
      const reg = value?.mcpServers?.["communication-core"]?.env?.COMMUNICATION_CORE_FACADE_REGISTRY;
      if (typeof reg === "string" && reg.trim()) return reg.trim();
    } catch {
      // ignore missing/unreadable candidate
    }
  }
  return null;
}

export async function resolveEmitConnection(options = {}) {
  const env = options.env ?? process.env;

  if (options.url && options.token) {
    const url = validateLoopbackMcpUrl(options.url);
    const caller = options.caller ?? {
      ...(options.callerMachine ? { machine_id: options.callerMachine } : {}),
      host: options.callerHost ?? "antigravity",
      surface: options.callerSurface ?? "desktop",
      conversation_id: options.callerId ?? DEFAULT_CALLER_ID,
    };
    return {
      url,
      token: options.token,
      caller,
      sharedFacade: options.sharedFacade === true,
      source: "direct",
    };
  }

  let selected = null;
  const explicitConnectionFile = options.connectionFile ?? env.COMMUNICATION_CORE_EMIT_CONNECTION;
  if (explicitConnectionFile) {
    const { path: connPath, value } = await readJsonFile(explicitConnectionFile, 65_536);
    if (Array.isArray(value?.connections)) {
      selected = await selectConnectionFromRegistry(connPath, value);
    } else {
      selected = { connection: value, connectionPath: connPath };
    }
  } else if (options.configPath) {
    const { path: cfgPath, value } = await readJsonFile(options.configPath);
    if (Array.isArray(value?.connections)) {
      selected = await selectConnectionFromRegistry(cfgPath, value);
    } else if (Array.isArray(value?.principals)) {
      selected = selectPrincipalFromCoreConfig(cfgPath, value);
    } else if (value && typeof value.token === "string") {
      selected = { connection: value, connectionPath: cfgPath };
    } else {
      throw new Error(`无法识别的配置文件格式: ${cfgPath}`);
    }
  } else if (env.COMMUNICATION_CORE_FACADE_REGISTRY) {
    const { path: regPath, value } = await readJsonFile(env.COMMUNICATION_CORE_FACADE_REGISTRY);
    selected = await selectConnectionFromRegistry(regPath, value);
  } else {
    const discoveredRegistry = await discoverDefaultRegistryFromLocalConfig(env);
    if (discoveredRegistry) {
      const { path: regPath, value } = await readJsonFile(discoveredRegistry);
      selected = await selectConnectionFromRegistry(regPath, value);
    } else {
      throw new Error(
        "未找到连接配置：请传入 --connection-file / --config / --url+--token，或设置环境变量 COMMUNICATION_CORE_EMIT_CONNECTION / COMMUNICATION_CORE_FACADE_REGISTRY",
      );
    }
  }

  const { connection, connectionPath } = selected;
  const token = options.token ?? connection?.token;
  if (typeof token !== "string" || !token.trim()) {
    throw new Error(`连接配置缺少有效 token: ${connectionPath}`);
  }

  let url;
  if (options.url) {
    url = validateLoopbackMcpUrl(options.url);
  } else {
    let endpointFilePath = options.endpointFile
      ? resolve(options.endpointFile)
      : resolveRelativePath(connectionPath, connection?.endpoint_file);
    if (!endpointFilePath && connectionPath) {
      const sibling = join(dirname(connectionPath), "active-service.endpoint.json");
      try {
        await readJsonFile(sibling, 65_536);
        endpointFilePath = sibling;
      } catch {
        // sibling endpoint does not exist
      }
    }
    if (!endpointFilePath) {
      throw new Error(`连接配置缺少 endpoint_file，且未传入 --endpoint-file 或 --url: ${connectionPath}`);
    }
    const { value: endpoint } = await readJsonFile(endpointFilePath, 65_536);
    if (endpoint?.state !== "listening") {
      throw new Error(`communication-core 当前未处于监听状态 (state=${String(endpoint?.state ?? "unknown")}): ${endpointFilePath}`);
    }
    url = validateLoopbackMcpUrl(endpoint.url);
  }

  const built = buildCallerFromConnection(connection, options);
  return {
    url,
    token,
    caller: options.caller ?? built.caller,
    sharedFacade: options.sharedFacade ?? built.sharedFacade,
    source: connectionPath,
  };
}

function parseRpcResponseText(contentType, bodyText) {
  const ct = String(contentType ?? "").toLowerCase();
  if (ct.includes("text/event-stream")) {
    const lines = bodyText.split(/\r?\n/);
    let lastJson = null;
    for (const line of lines) {
      if (line.startsWith("data:")) {
        const chunk = line.slice(5).trim();
        if (!chunk) continue;
        try {
          lastJson = JSON.parse(chunk);
        } catch {
          // 忽略非 JSON 事件行
        }
      }
    }
    if (lastJson !== null) return lastJson;
    throw new Error("SSE 响应中未找到有效 JSON-RPC 数据");
  }
  return JSON.parse(bodyText);
}

function extractToolError(toolResult) {
  if (toolResult?.structuredContent?.error) {
    return toolResult.structuredContent.error;
  }
  const textPart = Array.isArray(toolResult?.content)
    ? toolResult.content.find(item => item?.type === "text" && typeof item.text === "string")?.text
    : null;
  return {
    code: "tool_error",
    message: textPart ?? "工具调用返回错误",
  };
}

export async function emitLocalEventViaHttp(options = {}) {
  const {
    topic,
    title,
    summary,
    payload,
    eventId,
    traceId,
    hopCount,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  } = options;

  if (typeof topic !== "string" || !topic.trim()) {
    throw new Error("topic 必须是非空字符串");
  }
  if (payload !== undefined && !isPlainObject(payload)) {
    throw new Error("payload 必须是普通 JSON 对象");
  }
  if (hopCount !== undefined && (!Number.isSafeInteger(hopCount) || hopCount < 0)) {
    throw new Error("hopCount 必须是非负整数");
  }

  const conn = await resolveEmitConnection(options);
  const toolArgs = {
    caller: conn.caller,
    action: "emit",
    topic: topic.trim(),
    ...(title !== undefined ? { title } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(payload !== undefined ? { payload } : {}),
    ...(eventId !== undefined ? { event_id: eventId } : {}),
    ...(traceId !== undefined ? { trace_id: traceId } : {}),
    ...(hopCount !== undefined ? { hop_count: hopCount } : {}),
  };

  const rpcRequest = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "communication_events",
      arguments: toolArgs,
    },
  };

  const headers = {
    Authorization: `Bearer ${conn.token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(conn.sharedFacade ? { "X-Communication-Core-Shared-Facade": "1" } : {}),
  };

  const response = await fetchImpl(conn.url, {
    method: "POST",
    headers,
    body: JSON.stringify(rpcRequest),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });

  const bodyText = await response.text();
  let rpc;
  try {
    rpc = parseRpcResponseText(response.headers.get("content-type"), bodyText);
  } catch {
    return {
      ok: false,
      status: response.status,
      error: {
        code: "invalid_response",
        message: `服务端返回非 JSON-RPC 响应 (HTTP ${response.status})`,
      },
    };
  }

  if (!response.ok || rpc?.error) {
    return {
      ok: false,
      status: response.status,
      error: {
        code: rpc?.error?.data?.code ?? "rpc_error",
        message: rpc?.error?.message ?? `HTTP ${response.status}`,
      },
    };
  }

  const toolResult = rpc?.result;
  if (!toolResult || typeof toolResult !== "object") {
    return {
      ok: false,
      status: response.status,
      error: {
        code: "invalid_response",
        message: "JSON-RPC 响应缺少 result 字段",
      },
    };
  }

  if (toolResult.isError || toolResult.structuredContent?.ok === false || toolResult.structuredContent?.error) {
    return {
      ok: false,
      status: response.status,
      error: extractToolError(toolResult),
    };
  }

  return {
    ok: true,
    status: response.status,
    result: toolResult.structuredContent ?? toolResult,
  };
}

export async function runCli(argv = process.argv.slice(2), {
  env = process.env,
  fetchImpl = globalThis.fetch,
  stdout = text => process.stdout.write(text),
  stderr = text => process.stderr.write(text),
} = {}) {
  try {
    const args = parseCliArgs(argv);
    if (args.help) {
      stdout(`${USAGE_TEXT}\n`);
      return { exitCode: 0, help: true };
    }
    if (!args.topic || !args.topic.trim()) {
      throw new Error("缺少必填参数 --topic");
    }

    let payload;
    if (args.payload !== undefined) {
      payload = parsePayloadObject(args.payload, "--payload");
    } else if (args.payloadFile !== undefined) {
      const raw = await readFile(resolve(args.payloadFile), "utf8");
      payload = parsePayloadObject(raw, "--payload-file");
    }

    const receipt = await emitLocalEventViaHttp({
      ...args,
      payload,
      env,
      fetchImpl,
    });

    if (receipt.ok) {
      stdout(`${JSON.stringify(receipt)}\n`);
      return { exitCode: 0, receipt };
    }
    stderr(`${JSON.stringify(receipt)}\n`);
    return { exitCode: 1, receipt };
  } catch (error) {
    const receipt = {
      ok: false,
      error: {
        code: "emit_cli_error",
        message: error instanceof Error ? error.message : String(error),
      },
    };
    stderr(`${JSON.stringify(receipt)}\n`);
    return { exitCode: 1, receipt };
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = resolve(fileURLToPath(import.meta.url));
  const entryPath = resolve(process.argv[1]);
  return process.platform === "win32"
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isMainModule()) {
  const { exitCode } = await runCli();
  process.exitCode = exitCode;
}
