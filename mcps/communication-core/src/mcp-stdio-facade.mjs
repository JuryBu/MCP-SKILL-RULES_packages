import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createLinkedAbortSignal, withLinkedAbortSignal } from "./abort-signal.mjs";
import { communicationBoardTool, communicationContactsTool, communicationEventsTool, communicationToolEntries, listCommunicationToolDefinitions, withSubmittedCaller } from "./mcp-server.mjs";

export const FACADE_INSTRUCTIONS =
  "每次填写真实 caller 的 host 与稳定 conversation_id。唯一匹配登记时可省 machine_id、surface；有多个匹配须补齐。已登记的宿主统一入口无需逐个登记CID；broker未提供可信宿主CID，门面按登记选连接，未鉴别实际宿主来源。" +
  "目标按端和对话ID寻址，也可用原绑定或已启用的联系人。普通代理发送可省 origin，本人来源需要原授权。发送默认next_model_boundary，能中途插入就插入；仅明确延后时用when_idle。Codex新消息默认hidden，可用message_visibility=visible。QQ来信回原QQ。" +
  "等待投递或回复与确认处理分开，实际处理后才ACK。结果未知时查原请求ID，保持原dedupe_key，不自动重发。门面只连接原核心，不启动服务。已启用通讯录或交流板的本机入口按传入 caller 操作个人通讯录与交流板，回执原样回显传入对话，不扩大原有跨端授权。" +
  "QQ 最近内容无需绑定或启用采集；下载使用本调用者在对应窗口取得的 attachment_ref，结果未知先核原请求与目录。普通发送可省 dedupe_key 与 expires_at（同分钟去重、24h 过期）；ack_processing 可只填 caller、message_id、processing，附可选进度 note；合法 in_reply_to 回信可确认原信。";

const CONNECT_TIMEOUT_MS = 4000;
const CALL_TIMEOUT_MS = 49000;
const identityFields = { machine_id: 128, host: 64, surface: 64, conversation_id: 256 };
const callerScopeFields = ["machine_id", "host", "surface"];
const errors = {
  invalid_input: "调用参数无效，请填写真实的 caller.host 与 caller.conversation_id，并补全该工具所需字段",
  caller_unregistered: "当前caller全身份未获唯一登记授权",
  caller_unverified: "当前入口仅能查看共有通讯录",
  facade_config_invalid: "门面登记、连接或端点配置无效，请联系本机维护任务",
  facade_closed: "门面已关闭，请查询原请求状态",
  core_connect_failed: "未能连接原核心，本次工具操作尚未转交",
  core_call_failed: "核心调用未取得结果，请只查询原请求并保持原去重键",
  request_cancelled: "本次等待已取消，请查询原请求状态并保持原去重键",
};

const checkInput = "核对参数、对象或状态，修正后再发起一次调用；不要自动重试原请求。";
const checkCaller = "核对本次实际调用的对话及登记范围，不要换身份重试。";
const checkAuthorization = "核对当前连接的授权范围；不要重试这笔被拒的请求。";
const checkOriginal = "先查询原操作及对象状态，不要另发一笔来替代原请求。";
const businessFailures = new Map([
  ["invalid_input", ["本次工具参数未通过校验。", checkInput]],
  ["invalid_cursor", ["本次查询的游标无效。", "使用原查询返回的有效游标，不要自动重试这个游标。"]],
  ["caller_unregistered", ["当前对话未获唯一登记授权。", checkCaller]],
  ["caller_unverified", ["当前连接没有核实到可执行此操作的对话身份。", checkCaller]],
  ["caller_mismatch", ["来源对话与当前连接授权不一致。", checkCaller]],
  ["forbidden", ["当前连接没有这项操作的授权。", checkAuthorization]],
  ["target_not_found", ["未找到指定的目标。", checkInput]],
  ["message_not_found", ["未找到指定的原消息。", checkOriginal]],
  ["contact_not_found", ["没有找到指定的联系人或分组。", checkInput]],
  ["board_not_found", ["未找到可访问的交流板。", checkInput]],
  ["board_archived", ["指定的交流板已归档。", checkOriginal]],
  ["board_post_conflict", ["发帖标识与已有内容冲突。", checkOriginal]],
  ["board_quota_exceeded", ["交流板文件容量已达上限。", "先核对已有文件用量，不要自动重试。"]],
  ["contact_alias_conflict", ["联系人别名与已有条目冲突。", checkOriginal]],
  ["shared_alias_reserved", ["这个别名已用于本机共有联系人或分组。", checkInput]],
  ["event_subscription_not_found", ["未找到指定的事件订阅。", checkOriginal]],
  ["event_subscription_paused", ["指定的事件订阅已暂停。", checkOriginal]],
  ["event_subscription_limit", ["当前对话的事件订阅数已达上限。", "先查看本对话已有的订阅；不要自动重试。"]],
  ["event_alias_conflict", ["订阅别名与已有订阅冲突。", checkOriginal]],
  ["dedupe_conflict", ["本次参数与同一去重键下的原请求不一致。", checkOriginal]],
  ["processing_conflict", ["原消息已有完成状态，不能改为此次请求的状态。", checkOriginal]],
  ["invalid_state", ["原对象的当前状态不允许这项操作。", checkOriginal]],
]);
const recognizedDenials = new Map([
  ["target_not_authorized", "当前来源没有对目标对话执行该操作的授权。"],
  ["board_member_required", "这项操作只对交流板的活跃成员或管理员开放。"],
  ["board_subscription_required", "当前对话未订阅这块交流板，不能调整它的个人偏好。"],
  ["board_remote_contact_alias_unsupported", "跨机交流板调用不接受本机通讯录别名。"],
  ["relay_route_forbidden", "这条跨机路线或目标对话未获授权。"],
  ["relay_route_not_authorized", "当前连接未获目标机器或中继路线的授权。"],
]);

function failure(code) {
  const message = errors[code];
  return { isError: true, structuredContent: { error: { code, message } }, content: [{ type: "text", text: `${message}（${code}）` }] };
}

function presentBusinessFailure(result) {
  const state = result.structuredContent;
  const error = state?.error;
  const guide = businessFailures.get(error?.code);
  if (result.isError !== true || !guide || state.ok === true) return result;
  if ([state, error, error.details].some(fields => fields?.request_sent === true || fields?.outcome_unknown === true
      || fields?.outcomeUnknown === true || fields?.status === "unknown" || fields?.outcome === "unknown")) return result;
  const reason = error.reason_code;
  if (state.reason_code !== undefined || error.details?.reason_code !== undefined) return result;
  const description = reason === undefined ? guide[0] : error.code === "forbidden" ? recognizedDenials.get(reason) : undefined;
  if (!description) return result;
  const codeLabel = reason === undefined ? error.code : `${error.code}:${reason}`;
  const lines = ["**操作未完成**", "", description, "", `- 错误码：\`${codeLabel}\``, `- 下一步：${guide[1]}`];
  if (state.caller) lines.push("", "本次传入的对话：", "```json", JSON.stringify(state.caller), "```");
  return { ...result, isError: false, structuredContent: { ...state, ok: false }, content: [{ type: "text", text: lines.join("\n") }] };
}

function invalidConfig() {
  throw new Error("facade_config_invalid");
}

function exactObject(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function boundedText(value, maximum) {
  return typeof value === "string" && Boolean(value.trim()) && Buffer.byteLength(value, "utf8") <= maximum;
}

function identityKey(identity) {
  if (!exactObject(identity, Object.keys(identityFields)) || Object.entries(identityFields).some(([field, maximum]) => !boundedText(identity[field], maximum))) return null;
  return JSON.stringify(Object.keys(identityFields).map(field => identity[field]));
}

function callerScopeKey(scope) {
  if (!exactObject(scope, callerScopeFields) || callerScopeFields.some(field => !boundedText(scope[field], identityFields[field]))) return null;
  return JSON.stringify(callerScopeFields.map(field => scope[field]));
}

function selectConnection(connections, caller) {
  const scope = callerScopeKey(Object.fromEntries(callerScopeFields.map(field => [field, caller[field]])));
  return connections.find(connection => connection.scope === scope) ?? connections.find(connection => !connection.scope && connection.principal === identityKey(caller));
}

function completeFacadeCaller(connections, caller) {
  if (caller.machine_id !== undefined && caller.surface !== undefined) return identityKey(caller) ? caller : null;
  const candidates = new Map();
  for (const connection of connections) {
    const identity = connection.identity;
    if (caller.host !== identity.host || (caller.machine_id !== undefined && caller.machine_id !== identity.machine_id) ||
      (caller.surface !== undefined && caller.surface !== identity.surface) ||
      (!connection.scope && identity.conversation_id !== caller.conversation_id)) continue;
    const completed = { ...caller, machine_id: identity.machine_id, surface: identity.surface };
    candidates.set(identityKey(completed), completed);
  }
  return candidates.size === 1 ? candidates.values().next().value : null;
}

function pathKey(filePath) {
  if (typeof filePath !== "string" || !isAbsolute(filePath)) invalidConfig();
  const normalized = normalize(filePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function readJson(filePath, maximum = 1048576) {
  pathKey(filePath);
  const handle = await open(filePath, "r");
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size < 1 || stats.size > maximum) invalidConfig();
    const bytes = Buffer.alloc(maximum + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maximum) invalidConfig();
    const text = bytes.subarray(0, length).toString("utf8").replace(/^\uFEFF/, "");
    return { value: JSON.parse(text), fingerprint: digest(text) };
  } finally {
    await handle.close();
  }
}

async function readRegistry(registryFile) {
  const { value: registry } = await readJson(registryFile);
  if (!exactObject(registry, ["version", "connections"]) || registry.version !== 1 || !Array.isArray(registry.connections) || registry.connections.length < 1 || registry.connections.length > 128) invalidConfig();
  const paths = new Set();
  const identities = new Set();
  const scopes = new Set();
  const tokens = new Set();
  const connections = [];
  for (const item of registry.connections) {
    if (!exactObject(item, ["connection_file"])) invalidConfig();
    const profilePath = pathKey(item.connection_file);
    if (paths.has(profilePath)) invalidConfig();
    paths.add(profilePath);
    const profile = await readJson(item.connection_file, 65536);
    const connection = profile.value;
    const hasScope = Object.hasOwn(connection ?? {}, "caller_scope");
    if (!exactObject(connection, ["endpoint_file", "identity", "token", ...(hasScope ? ["caller_scope"] : [])])) invalidConfig();
    const principal = identityKey(connection.identity);
    if (!principal || identities.has(principal) || !boundedText(connection.token, 4096) || !/^[A-Za-z0-9._~+/-]+=*$/.test(connection.token)) invalidConfig();
    const scope = hasScope ? callerScopeKey(connection.caller_scope) : null;
    if (hasScope) {
      if (!scope || scopes.has(scope) || connection.identity.conversation_id !== "*" || callerScopeFields.some(field => connection.identity[field] !== connection.caller_scope[field])) invalidConfig();
      scopes.add(scope);
    } else if (connection.identity.conversation_id === "*") invalidConfig();
    identities.add(principal);
    const tokenKey = digest(connection.token);
    if (tokens.has(tokenKey)) invalidConfig();
    tokens.add(tokenKey);
    const endpoint = (await readJson(connection.endpoint_file, 65536)).value;
    if (endpoint.version !== 1 || endpoint.state !== "listening" || !boundedText(endpoint.owner_id, 256) || !Number.isSafeInteger(endpoint.pid) || endpoint.pid < 1 || pathKey(endpoint.endpoint_file) !== pathKey(connection.endpoint_file) || !boundedText(endpoint.started_at, 128)) invalidConfig();
    pathKey(endpoint.config_path);
    pathKey(endpoint.state_dir);
    if (typeof endpoint.url !== "string" || !/^http:\/\/(127\.0\.0\.1|localhost)(?::[0-9]{1,5})?\/mcp$/.test(endpoint.url)) invalidConfig();
    const url = new URL(endpoint.url);
    if (url.port === "0" || url.username || url.password || url.search || url.hash || url.pathname !== "/mcp") invalidConfig();
    const key = digest(JSON.stringify([profilePath, profile.fingerprint, principal, endpoint.owner_id, url.href, pathKey(endpoint.config_path), pathKey(endpoint.state_dir), endpoint.started_at]));
    connections.push({ key, principal, scope, url: url.href, token: connection.token, identity: connection.identity });
  }
  return connections;
}

async function withSignal(operation, signal) {
  if (signal.aborted) throw new Error("request_cancelled");
  let aborted;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        if (signal.aborted) throw new Error("request_cancelled");
        return operation();
      }),
      new Promise((resolve, reject) => {
        aborted = () => reject(new Error("request_cancelled"));
        signal.addEventListener("abort", aborted, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", aborted);
  }
}

export async function createFacadeHttpClient({ url, token, signal, timeoutMs }) {
  const endpoint = new URL(url);
  // StreamableHTTPClientTransport 在单连接生命周期内复用同一 _abortController.signal；
  // 按 initSignal 缓存隔离链接并在 client.close() 时统一摘除，避免重复挂监听。
  const linkedSignals = new Map();
  const linkFetchSignal = initSignal => {
    if (!initSignal || initSignal === signal) return signal;
    let entry = linkedSignals.get(initSignal);
    if (!entry) {
      entry = createLinkedAbortSignal({ signals: [signal, initSignal] });
      linkedSignals.set(initSignal, entry);
      const forget = () => {
        if (linkedSignals.get(initSignal) === entry) linkedSignals.delete(initSignal);
      };
      entry.signal.addEventListener("abort", forget, { once: true });
    }
    return entry.signal;
  };
  const cleanupFetchSignals = () => {
    for (const entry of linkedSignals.values()) entry.cleanup();
    linkedSignals.clear();
  };
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${token}`, "X-Communication-Core-Shared-Facade": "1" }, redirect: "error" },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    fetch: (input, init) => {
      if (new URL(input instanceof Request ? input.url : input).href !== endpoint.href) throw new Error("facade_endpoint_changed");
      return fetch(input, { ...init, redirect: "error", signal: linkFetchSignal(init?.signal) });
    },
  });
  const client = new Client({ name: "communication-core-broker-facade", version: "0.1.0" });
  const originalClose = client.close.bind(client);
  client.close = async (...closeArgs) => {
    try {
      return await originalClose(...closeArgs);
    } finally {
      cleanupFetchSignals();
    }
  };
  try {
    await withLinkedAbortSignal({ signals: [signal], timeoutMs }, async ({ signal: connecting }) => {
      await withSignal(() => client.connect(transport, { signal: connecting, timeout: timeoutMs }), connecting);
    });
    return client;
  } catch {
    await client.close().catch(() => {});
    throw new Error("core_connect_failed");
  }
}

export async function createMcpStdioFacade({ registryFile = process.env.COMMUNICATION_CORE_FACADE_REGISTRY, clientFactory = createFacadeHttpClient,
  includeContacts = process.env.COMMUNICATION_CORE_FACADE_CONTACTS === "1",
  includeMultiRecipient = process.env.COMMUNICATION_CORE_FACADE_MULTI_RECIPIENT === "1",
  includeBoard = process.env.COMMUNICATION_CORE_FACADE_BOARD === "1",
  includeEvents = process.env.COMMUNICATION_CORE_FACADE_EVENTS === "1" } = {}) {
  try { await readRegistry(registryFile); } catch { throw new Error("facade_config_invalid"); }
  const features = { includeContacts, includeMultiRecipient, includeBoard, includeEvents };
  const entries = communicationToolEntries(features);
  const clients = new Map();
  const ownedClients = new Set();
  const lifetime = new AbortController();
  let closePromise;
  const server = new Server({ name: "communication-core-broker-facade", version: "0.1.0" }, { capabilities: { tools: {} }, instructions: FACADE_INSTRUCTIONS });

  async function retire(entry, force = false) {
    entry.retired = true;
    if (clients.get(entry.key) === entry) clients.delete(entry.key);
    if (!force && entry.active) return;
    if (entry.closing) return entry.closing;
    entry.controller.abort();
    entry.closing = entry.ready.then(client => client.close()).catch(() => {}).finally(() => {
      entry.cleanupSignal?.();
      ownedClients.delete(entry);
    });
    return entry.closing;
  }

  async function callTool(name, args, extra = {}) {
    if (lifetime.signal.aborted) return failure("facade_closed");
    const definition = entries.find(entry => entry.definition.name === name);
    if (!definition) return failure("invalid_input");
    const parsed = definition.validator.safeParse(args);
    if (!parsed.success || parsed.data.caller.conversation_id === "*") return presentBusinessFailure(failure("invalid_input"));
    const submittedCaller = (definition === communicationContactsTool || definition === communicationBoardTool || definition === communicationEventsTool) ? parsed.data.caller : undefined;
    const fail = code => presentBusinessFailure(withSubmittedCaller(failure(code), submittedCaller));
    // 强制 isolate：防止 extra.signal 缺省时将长命 lifetime.signal 直接交给不清理监听的 MCP SDK
    const callLinked = createLinkedAbortSignal({ signals: [lifetime.signal, extra.signal], isolate: true });
    const { signal } = callLinked;
    try {
      let snapshot;
      try { snapshot = await readRegistry(registryFile); } catch {
        await Promise.all([...clients.values()].map(entry => retire(entry)));
        return fail("facade_config_invalid");
      }
      if (signal.aborted) return fail("request_cancelled");
      const currentKeys = new Set(snapshot.map(connection => connection.key));
      await Promise.all([...clients.values()].filter(entry => !currentKeys.has(entry.key)).map(entry => retire(entry)));
      const caller = completeFacadeCaller(snapshot, parsed.data.caller);
      const connection = caller && selectConnection(snapshot, caller);
      if (!connection) return fail("caller_unregistered");
      let entry = clients.get(connection.key);
      if (!entry) {
        const controller = new AbortController();
        const entryLinked = createLinkedAbortSignal({ signals: [lifetime.signal, controller.signal] });
        entry = { key: connection.key, controller, cleanupSignal: entryLinked.cleanup, active: 0, retired: false, closing: false };
        entry.ready = Promise.resolve().then(() => clientFactory({ url: connection.url, token: connection.token, identity: { ...connection.identity }, signal: entryLinked.signal, timeoutMs: CONNECT_TIMEOUT_MS }));
        entry.ready.catch(() => {});
        clients.set(connection.key, entry);
        ownedClients.add(entry);
      }
      entry.active += 1;
      let started = false;
      try {
        const client = await withSignal(() => entry.ready, signal);
        let current;
        try { current = await readRegistry(registryFile); } catch {
          await Promise.all([...clients.values()].map(candidate => retire(candidate)));
          return fail("facade_config_invalid");
        }
        const currentCaller = completeFacadeCaller(current, parsed.data.caller);
        if (!currentCaller || identityKey(currentCaller) !== identityKey(caller) || selectConnection(current, currentCaller)?.key !== connection.key) {
          await retire(entry);
          return fail("caller_unregistered");
        }
        if (signal.aborted) return fail("request_cancelled");
        started = true;
        const result = await withSignal(() => client.callTool({ name, arguments: { ...parsed.data, caller } }, undefined, { signal, timeout: CALL_TIMEOUT_MS, maxTotalTimeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: false }), signal);
        const validated = CallToolResultSchema.safeParse(result);
        if (!validated.success) throw new Error("core_call_failed");
        return presentBusinessFailure(withSubmittedCaller(validated.data, submittedCaller));
      } catch {
        entry.retired = true;
        return fail(signal.aborted ? "request_cancelled" : started ? "core_call_failed" : "core_connect_failed");
      } finally {
        entry.active -= 1;
        if (entry.retired) await retire(entry);
      }
    } finally {
      callLinked.cleanup();
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listCommunicationToolDefinitions(features) }));
  server.setRequestHandler(CallToolRequestSchema, (request, extra) => callTool(request.params.name, request.params.arguments, extra));

  function close() {
    if (closePromise) return closePromise;
    lifetime.abort();
    closePromise = Promise.resolve().then(async () => {
      await server.close().catch(() => {});
      await Promise.all([...ownedClients].map(entry => retire(entry, true)));
    });
    return closePromise;
  }

  server.onclose = () => { void close(); };
  return { server, callTool, connect: (transport = new StdioServerTransport()) => server.connect(transport), close };
}
