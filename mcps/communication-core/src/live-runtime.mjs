import { mkdir, readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { withLinkedAbortSignal } from "./abort-signal.mjs";
import { CoreError, assertExactKeys, digest, identityKey, normalizeIdentity, normalizeTarget, requireInteger, requireText } from "./contracts.mjs";
import { CommunicationCore } from "./core.mjs";
import { MessageStore } from "./store.mjs";
import { createChannelDownloadLedger } from "./channel-download-ledger.mjs";
import { createMcpHttpServer } from "./mcp-server.mjs";
import { AntigravityDeliveryAdapter } from "./adapters/antigravity.mjs";
import { AntigravityLsTransport } from "./transports/antigravity-ls.mjs";
import { CodexDeliveryAdapter } from "./adapters/codex.mjs";
import { CodexProxyTransport } from "./transports/codex-proxy.mjs";
import { loadCodexSourceRecovery, loadCodexStatusSource } from "./codex-source-recovery.mjs";
import { NapcatMcpTransport } from "./transports/napcat-mcp.mjs";
import { createOwnerSourceTitleReader, NapcatOwnerAdapter } from "./adapters/napcat-owner.mjs";
import { REPLY_OVERDUE_PRINCIPAL_ID } from "./adapters/host-message.mjs";
import { CatLinkOwnerAdapter, catLinkOwnerAdapterId, catLinkOwnerBridgePort, isCatLinkOwnerAdapterId, validateCatLinkOwnerToken } from "./adapters/catlink-owner.mjs";
import { acquireRuntimeLease } from "./runtime-lease.mjs";
import { normalizeReplyForwardingRules } from "./reply-forwarding.mjs";
import { normalizeHostScope } from "./conversation-directory.mjs";
import { HostConversationContent, normalizeHostContentGrants } from "./host-conversation-content.mjs";
import { createCodexConversationContent } from "./codex-conversation-content.mjs";
import { createAntigravityConversationContent } from "./antigravity-conversation-content.mjs";
import { createAntigravitySummaryIndex } from "./antigravity-summary-index.mjs";
import { WindsurfAcpDeliveryAdapter } from "./adapters/windsurf-acp.mjs";
import { WindsurfAcpTransport } from "./transports/windsurf-acp-transport.mjs";
import { createWindsurfConversationContent } from "./windsurf-conversation-content.mjs";
import { HostStatusProvider, createAntigravityStatusReader, createCodexStatusReader } from "./host-status.mjs";
import { createWindsurfDesktopStatusReader } from "./windsurf-desktop-status.mjs";
import { WindowIngressController } from "./window-ingress.mjs";
import { CORE_RELAY_ADAPTER, attachCoreRelay, prepareCoreRelay } from "./core-relay-bridge.mjs";
import { isAuthorizedBoardPrincipal, LOCAL_MODEL_HOSTS, restrictBoardRelayDispatcher } from "./board-entry-contract.mjs";
import { createCoreBoardLocalNotifier } from "./board-local-notifier.mjs";
import { normalizeBoardAddress } from "./conversation-address-book.mjs";
import { createEventStore } from "./event-store.mjs";
import { EventHub } from "./event-hub.mjs";
import { evaluateMatch, validateMatchRule } from "./event-matcher.mjs";
import { createGithubProvider } from "./event-providers/github.mjs";
import { createLocalFileProvider } from "./event-providers/local-file.mjs";
import { createLocalEventProvider } from "./event-providers/local-event.mjs";
import { createTimerProvider } from "./event-providers/timer.mjs";
import { QqOfflineMonitor, createSafeLocalMaintenanceAlertSink } from "./qq-offline-monitor.mjs";
import { DEFAULT_OVERDUE_POLL_INTERVAL_MS, normalizeReplyOverdueThresholds, ReplyOverdueMonitor } from "./reply-overdue-monitor.mjs";

const MAX_ENTRIES = 256;
const IDENTITY_FIELDS = ["machine_id", "host", "surface", "conversation_id"];
const ADAPTER_KINDS = new Set(["antigravity", "codex_proxy", "napcat_owner", "windsurf_acp"]);
const ADAPTER_HOSTS = { antigravity: "antigravity", codex_proxy: "codex", napcat_owner: "qq", windsurf_acp: "windsurf" };

function invalidConfiguration() {
  return new CoreError("invalid_config", "真实测试配置无效，请核对显式目标、授权与接入列表");
}

function boundedList(value, maximum = MAX_ENTRIES, minimum = 1) {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) throw invalidConfiguration();
  return value;
}

function uniqueTextList(value, name, maximum = MAX_ENTRIES, minimum = 1, maxBytes = 256) {
  const values = boundedList(value, maximum, minimum).map(entry => requireText(entry, name, maxBytes));
  if (new Set(values).size !== values.length) throw invalidConfiguration();
  return values;
}

function catLinkOutboundConfiguration(value, targets, adapters, principals, localMachineId) {
  if (value === undefined) return undefined;
  assertExactKeys(value, ["base_url", "bearer_token", "routes"], "猫猫连线出站配置");
  if (!localMachineId) throw invalidConfiguration();
  catLinkOwnerBridgePort(value.base_url);
  const bearerToken = validateCatLinkOwnerToken(value.bearer_token);
  if (principals.some(principal => principal.token === bearerToken)) throw invalidConfiguration();
  const usedSurfaces = new Set();
  const routes = boundedList(value.routes, 2).map(route => {
    assertExactKeys(route, ["binding_id", "mode"], "猫猫连线出站路线");
    const bindingId = requireText(route.binding_id, "catlink.binding_id", 128);
    const target = targets.find(candidate => candidate.binding_id === bindingId);
    const adapter = adapters.find(candidate => candidate.id === target?.adapter_id);
    if (route.mode !== "catlink_primary" || target?.machine_id !== localMachineId || target.host !== "qq"
      || !["private", "group"].includes(target.surface) || usedSurfaces.has(target.surface)
      || adapter?.kind !== "napcat_owner") throw invalidConfiguration();
    usedSurfaces.add(target.surface);
    return { target: { ...target, adapter_id: catLinkOwnerAdapterId(bindingId) }, legacyAdapter: adapter };
  });
  return { baseUrl: value.base_url, bearerToken, routes };
}

function ownerReplyConfiguration(value) {
  if (value === undefined) return undefined;
  assertExactKeys(value, ["enabled", "target_key", "route_generation", "owner_sender_allowlist"], "QQ回信配置");
  if (typeof value.enabled !== "boolean") throw invalidConfiguration();
  if (!value.enabled) {
    if (Object.keys(value).length !== 1) throw invalidConfiguration();
    return { enabled: false };
  }
  const owners = uniqueTextList(Array.from(boundedList(value.owner_sender_allowlist, 32)), "owner_sender", 32, 1, 20);
  if (owners.some(sender => !/^[1-9]\d{0,19}$/.test(sender))) throw invalidConfiguration();
  return {
    enabled: true,
    targetKey: requireText(value.target_key, "reply_target_key", 256),
    routeGeneration: requireInteger(value.route_generation, "reply_route_generation", 1),
    ownerSenderAllowlist: owners,
  };
}

function ownerWindowSourcesFor(windows, targets, adapters) {
  const keys = new Set();
  return windows.filter(window => window.channel === "qq").map(window => {
    const target = targets.find(candidate => candidate.binding_id === window.binding_id);
    const adapter = adapters.find(candidate => candidate.id === target?.adapter_id);
    if (target?.host !== "qq" || target.surface !== window.window_type || adapter?.kind !== "napcat_owner"
      || !adapter.reply_events?.enabled || adapter.reply_events.targetKey !== target.conversation_id) throw invalidConfiguration();
    requireText(target.conversation_id, "window_target_key", 64);
    const windowKey = `window:${digest([window.channel, window.component, window.window_type, window.window_id])}`;
    const routeKey = `communication-core-window:${digest([windowKey, target.binding_id, adapter.conversation_id])}`;
    if (keys.has(windowKey) || routeKey === adapter.route_key) throw invalidConfiguration();
    keys.add(windowKey);
    return {
      window_key: windowKey, channel: window.channel, component: window.component, window_type: window.window_type,
      window_id: window.window_id, channel_binding_id: target.binding_id, target_key: target.conversation_id,
      route_key: routeKey, conversation_id: adapter.conversation_id, source_target: normalizeTarget(target),
      owner_sender_allowlist: [...adapter.reply_events.ownerSenderAllowlist],
    };
  });
}

function windowCaptureStatus(controller, windowKey, enabled) {
  const state = controller.getStatus(windowKey);
  const pendingOperation = state.pending_registration ? "register" : state.pending_close ? "close" : null;
  return {
    consumer_enabled: enabled, status: !enabled && state.status === "pending" && !pendingOperation ? "blocked" : state.status,
    native_status: state.status === "closed" ? "closed" : state.status === "ready" ? "open" : "unconfirmed",
    provider_generation: state.provider_generation,
    confirmed_mapping_generation: state.confirmed_mapping_generation,
    pending_operation: pendingOperation,
    blocked_retry_count: state.blocked_retry_count, last_blocked_retry_at: state.last_blocked_retry_at,
    gap: state.gap ? { code: state.gap.code, detected_at: state.gap.detected_at } : null,
    last_error: state.last_error,
  };
}

function windowTransportFor(transport) {
  const methods = ["registerOwnerWindowRoute", "getOwnerWindowRoute", "closeOwnerWindowRoute", "readOwnerWindowEvents"];
  if (methods.every(method => typeof transport?.[method] === "function")) return transport;
  return Object.fromEntries(methods.map(method => [method, (...args) => {
    if (typeof transport?.[method] === "function") return transport[method](...args);
    throw new CoreError("OWNER_WINDOW_UNSUPPORTED", "当前窗口提供方尚无此接口", { request_sent: false });
  }]));
}

function connectWindowManagement(core, controller, sources, enabled, isClosing, report) {
  const manage = core.manageChannelBinding.bind(core);
  const keys = new Set(sources.map(source => source.window_key));
  core.manageChannelBinding = async (context, input) => {
    if (isClosing()) throw new CoreError("service_closing", "当前服务正在退出");
    const result = await manage(context, input);
    if (!result || typeof result !== "object") return result;
    let failed = false;
    if (["bind", "remove"].includes(input.action) && keys.has(result.window_key)) {
      try { await controller.synchronize(result.window_key); } catch {
        failed = true;
        report("窗口对应关系已保存，原生捕获同步尚未确认\n");
      }
    }
    const decorate = binding => {
      if (!keys.has(binding.window_key)) return binding;
      let capture;
      try { capture = windowCaptureStatus(controller, binding.window_key, enabled); } catch {
        capture = { consumer_enabled: enabled, status: "blocked", native_status: "unconfirmed", last_error: "window_ingress_state_unavailable" };
      }
      if (failed) capture = { ...capture, status: capture.pending_operation ? "pending" : "blocked", native_status: "unconfirmed", last_error: "window_ingress_synchronize_unconfirmed" };
      return { ...binding, capture };
    };
    return input.action === "list" ? { ...result, bindings: result.bindings.map(decorate) } : decorate(result);
  };
}

async function readConfiguration(configPath) {
  try {
    const information = await stat(configPath);
    if (!information.isFile() || information.size > 1048576) throw invalidConfiguration();
    const text = await readFile(configPath, "utf8");
    if (Buffer.byteLength(text, "utf8") > 1048576) throw invalidConfiguration();
    const configuration = JSON.parse(text.replace(/^\uFEFF/, ""));
    assertExactKeys(configuration, ["adapter_mode", "host", "port", "principals", "targets", "adapters", "allowed_conversation_ids", "delivery_timeout_ms", "reply_forwarding", "conversation_routes", "channel_windows", "window_ingress_enabled", "status_hosts", "address_book_file", "local_machine_id", "multi_recipient_enabled", "catlink_outbound"], "真实测试配置");
    if (configuration.adapter_mode !== "live_test") throw invalidConfiguration();
    let addressBook;
    if (configuration.address_book_file !== undefined) {
      const path = requireText(configuration.address_book_file, "address_book_file", 32768);
      if (!isAbsolute(path)) throw invalidConfiguration();
      const information = await stat(path);
      if (!information.isFile() || information.size > 1048576) throw invalidConfiguration();
      const text = await readFile(path, "utf8");
      if (Buffer.byteLength(text, "utf8") > 1048576) throw invalidConfiguration();
      const saved = JSON.parse(text.replace(/^\uFEFF/, ""));
      assertExactKeys(saved, ["schema_version", "machine_id", "entries", "machine_routes", "groups"], "本机共有通讯录配置");
      if (saved.schema_version !== 1) throw invalidConfiguration();
      addressBook = {
        machineId: requireText(saved.machine_id, "machine_id", 128),
        sharedContacts: boundedList(saved.entries, 512, 0),
        sharedGroups: boundedList(saved.groups ?? [], 64, 0),
        machineRoutes: boundedList(saved.machine_routes ?? [], 128, 0),
      };
    }
    const host = configuration.host === undefined ? "127.0.0.1" : configuration.host;
    if (!["127.0.0.1", "localhost"].includes(host)) throw invalidConfiguration();
    const port = requireInteger(configuration.port === undefined ? 0 : configuration.port, "port", 0, 65535);
    const deliveryTimeoutMs = requireInteger(configuration.delivery_timeout_ms === undefined ? 15000 : configuration.delivery_timeout_ms, "delivery_timeout_ms", 1000, 30000);
    const windowIngressEnabled = configuration.window_ingress_enabled === undefined ? false : configuration.window_ingress_enabled;
    if (typeof windowIngressEnabled !== "boolean") throw invalidConfiguration();
    const allowedConversationIds = new Set(uniqueTextList(configuration.allowed_conversation_ids, "allowed_conversation_id"));
    const adapterIds = new Set();
    const adapters = boundedList(configuration.adapters).map(entry => {
      const allowed = entry.kind === "codex_proxy" ? ["id", "kind", "connection_file"]
        : entry.kind === "napcat_owner" ? ["id", "kind", "base_url", "route_key", "conversation_id", "reply_hint", "reply_events", "allowed_attachment_roots", "max_attachment_bytes", "max_attachments_per_message"]
        : entry.kind === "windsurf_acp" ? ["id", "kind", "max_active_clients", "idle_ttl_ms"]
        : ["id", "kind", "conversation_index_file"];
      assertExactKeys(entry, allowed, "接入模块");
      const id = requireText(entry.id, "adapter.id", 128);
      if (adapterIds.has(id) || isCatLinkOwnerAdapterId(id) || !ADAPTER_KINDS.has(entry.kind)) throw invalidConfiguration();
      adapterIds.add(id);
      if (entry.kind === "codex_proxy") {
        const connectionFile = requireText(entry.connection_file, "connection_file", 32768);
        if (!isAbsolute(connectionFile)) throw invalidConfiguration();
        return { id, kind: entry.kind, connection_file: connectionFile };
      }
      if (entry.kind === "windsurf_acp") {
        const maxActive = entry.max_active_clients === undefined ? 8 : requireInteger(entry.max_active_clients, "max_active_clients", 1, 16);
        const idleTtl = entry.idle_ttl_ms === undefined ? 180000 : requireInteger(entry.idle_ttl_ms, "idle_ttl_ms", 15000, 3600000);
        return { id, kind: entry.kind, max_active_clients: maxActive, idle_ttl_ms: idleTtl };
      }
      if (entry.kind === "napcat_owner") {
        let allowedAttachmentRoots;
        if (entry.allowed_attachment_roots !== undefined) {
          allowedAttachmentRoots = boundedList(entry.allowed_attachment_roots, 32, 0).map(root => {
            const text = requireText(root, "allowed_attachment_root", 1024);
            if (!isAbsolute(text) || text.startsWith("\\\\") || text.startsWith("//")) throw invalidConfiguration();
            return text;
          });
        }
        const maxAttachmentBytes = entry.max_attachment_bytes === undefined
          ? undefined
          : requireInteger(entry.max_attachment_bytes, "max_attachment_bytes", 1, 2147483648);
        const maxAttachmentsPerMessage = entry.max_attachments_per_message === undefined
          ? undefined
          : requireInteger(entry.max_attachments_per_message, "max_attachments_per_message", 1, 32);
        return {
          id, kind: entry.kind,
          base_url: requireText(entry.base_url, "base_url", 2048),
          route_key: requireText(entry.route_key, "route_key", 256),
          conversation_id: requireText(entry.conversation_id, "conversation_id", 256),
          ...(entry.reply_hint === undefined ? {} : { reply_hint: requireText(entry.reply_hint, "reply_hint", 512) }),
          ...(entry.reply_events === undefined ? {} : { reply_events: ownerReplyConfiguration(entry.reply_events) }),
          ...(allowedAttachmentRoots === undefined ? {} : { allowed_attachment_roots: allowedAttachmentRoots }),
          ...(maxAttachmentBytes === undefined ? {} : { max_attachment_bytes: maxAttachmentBytes }),
          ...(maxAttachmentsPerMessage === undefined ? {} : { max_attachments_per_message: maxAttachmentsPerMessage }),
        };
      }
      if (entry.conversation_index_file === undefined) return { id, kind: entry.kind };
      const indexFile = requireText(entry.conversation_index_file, "conversation_index_file", 32768);
      if (!isAbsolute(indexFile) || basename(indexFile) !== "conversation_summaries.db") throw invalidConfiguration();
      return { id, kind: entry.kind, conversation_index_file: indexFile };
    });
    const bindingIds = new Set();
    const targetIdentities = new Set();
    const targets = boundedList(configuration.targets).map(entry => {
      assertExactKeys(entry, [...IDENTITY_FIELDS, "binding_id", "binding_generation", "adapter_id", "capabilities", "evidence"], "真实测试目标");
      if (entry.capabilities !== undefined) {
        assertExactKeys(entry.capabilities, ["next_model_boundary", "when_idle"], "目标能力");
        if (Object.values(entry.capabilities).some(value => typeof value !== "boolean")) throw invalidConfiguration();
      }
      const target = normalizeTarget(entry);
      const adapterKind = adapters.find(adapter => adapter.id === target.adapter_id)?.kind;
      if (target.host !== ADAPTER_HOSTS[adapterKind]) throw invalidConfiguration();
      const identity = identityKey(target);
      if (!allowedConversationIds.has(target.conversation_id) || !adapterIds.has(target.adapter_id) || bindingIds.has(target.binding_id) || targetIdentities.has(identity)) throw invalidConfiguration();
      bindingIds.add(target.binding_id);
      targetIdentities.add(identity);
      return target;
    });
    for (const adapter of adapters) {
      if (adapter.reply_events?.enabled && (!targets.some(target => target.adapter_id === adapter.id)
        || targets.some(target => target.adapter_id === adapter.id && target.conversation_id !== adapter.reply_events.targetKey))) throw invalidConfiguration();
    }
    const principalIds = new Set();
    const tokens = new Set();
    const principals = boundedList(configuration.principals).map(entry => {
      assertExactKeys(entry, ["id", "token", "identity", "allowed_targets", "origin_kinds", "channel_component", "caller_scope", "allowed_target_scopes", "allowed_channel_reads", "allowed_channel_downloads", "allowed_host_lists", "allowed_host_snapshots", "address_book_identity_bound"], "连接授权");
      assertExactKeys(entry.identity, IDENTITY_FIELDS, "来源对话身份");
      const id = requireText(entry.id, "principal.id", 128);
      if (id === "system:board-notifier" || id === "system:event-notifier"
        || id === REPLY_OVERDUE_PRINCIPAL_ID || id.startsWith("relay-peer:")) throw invalidConfiguration();
      const token = requireText(entry.token, "principal.token", 4096);
      if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token) || principalIds.has(id) || tokens.has(token)) throw invalidConfiguration();
      principalIds.add(id);
      tokens.add(token);
      const allowedTargets = uniqueTextList(entry.allowed_targets, "allowed_target", MAX_ENTRIES, 0, 128);
      if (allowedTargets.some(bindingId => !bindingIds.has(bindingId))) throw invalidConfiguration();
      const channelReads = entry.allowed_channel_reads === undefined ? undefined
        : uniqueTextList(entry.allowed_channel_reads, "allowed_channel_read", MAX_ENTRIES, 0, 128);
      const channelDownloads = entry.allowed_channel_downloads === undefined ? undefined
        : uniqueTextList(entry.allowed_channel_downloads, "allowed_channel_download", MAX_ENTRIES, 0, 128);
      if ([...(channelReads ?? []), ...(channelDownloads ?? [])].some(bindingId => !targets.some(target => target.binding_id === bindingId && target.host === "qq"))) {
        throw invalidConfiguration();
      }
      const identity = normalizeIdentity(entry.identity);
      const callerScope = entry.caller_scope === undefined ? undefined : normalizeHostScope(entry.caller_scope);
      if (callerScope && (identity.conversation_id !== "*" || Object.entries(callerScope).some(([field, value]) => identity[field] !== value))) throw invalidConfiguration();
      if (!callerScope && identity.conversation_id === "*") throw invalidConfiguration();
      if (entry.address_book_identity_bound !== undefined && typeof entry.address_book_identity_bound !== "boolean") throw invalidConfiguration();
      if (entry.address_book_identity_bound === true && (addressBook?.machineId !== identity.machine_id ||
        (callerScope && !LOCAL_MODEL_HOSTS.has(callerScope.host)))) throw invalidConfiguration();
      const targetScopes = entry.allowed_target_scopes === undefined ? undefined : boundedList(entry.allowed_target_scopes, 32, 0).map(normalizeHostScope);
      if (targetScopes && new Set(targetScopes.map(scope => JSON.stringify(scope))).size !== targetScopes.length) throw invalidConfiguration();
      const originKinds = uniqueTextList(entry.origin_kinds ?? ["agent_message"], "origin_kind", 32, 1, 64);
      if (callerScope && originKinds.some(kind => kind !== "agent_message")) throw invalidConfiguration();
      const hostLists = entry.allowed_host_lists === undefined ? undefined : normalizeHostContentGrants(entry.allowed_host_lists, false);
      const hostSnapshots = entry.allowed_host_snapshots === undefined ? undefined : normalizeHostContentGrants(entry.allowed_host_snapshots, true);
      return {
        id,
        token,
        identity,
        allowed_targets: allowedTargets,
        ...(channelReads === undefined ? {} : { allowed_channel_reads: channelReads }),
        ...(channelDownloads === undefined ? {} : { allowed_channel_downloads: channelDownloads }),
        ...(hostLists === undefined ? {} : { allowed_host_lists: hostLists }),
        ...(hostSnapshots === undefined ? {} : { allowed_host_snapshots: hostSnapshots }),
        ...(callerScope ? { caller_scope: callerScope } : {}),
        ...(targetScopes ? { allowed_target_scopes: targetScopes } : {}),
        ...(entry.address_book_identity_bound !== undefined ? { address_book_identity_bound: entry.address_book_identity_bound } : {}),
        origin_kinds: originKinds,
        ...(entry.channel_component === undefined ? {} : { channel_component: requireText(entry.channel_component, "channel_component", 64) }),
      };
    });
    const replyForwarding = boundedList(configuration.reply_forwarding ?? [], 32, 0).map(rule => {
      assertExactKeys(rule, ["id", "source_principal_id", "from_binding_id", "to_binding_id", "ttl_ms", "adopt_reply_events"], "回信转交规则");
      const target = targets.find(entry => entry.binding_id === rule.from_binding_id);
      const adapter = target && adapters.find(entry => entry.id === target.adapter_id);
      if (target?.host !== "qq" || !adapter?.reply_events?.enabled) throw invalidConfiguration();
      return { ...rule, owner_sender_allowlist: [...adapter.reply_events.ownerSenderAllowlist] };
    });
    normalizeReplyForwardingRules({ rules: replyForwarding, targets, principals });
    const conversationRoutes = boundedList(configuration.conversation_routes ?? [], 32, 0).map(entry => {
      assertExactKeys(entry, ["machine_id", "host", "surface", "adapter_id", "capabilities"], "宿主投递接线");
      const scope = normalizeHostScope({ machine_id: entry.machine_id, host: entry.host, surface: entry.surface });
      const adapterId = requireText(entry.adapter_id, "adapter_id", 128);
      const adapter = adapters.find(candidate => candidate.id === adapterId);
      if (!adapter || ADAPTER_HOSTS[adapter.kind] !== scope.host || scope.host === "qq") throw invalidConfiguration();
      assertExactKeys(entry.capabilities, ["next_model_boundary", "when_idle"], "宿主投递能力");
      if (Object.values(entry.capabilities).some(value => typeof value !== "boolean")) throw invalidConfiguration();
      return { ...scope, adapter_id: adapterId, capabilities: { ...entry.capabilities } };
    });
    if (new Set(conversationRoutes.map(({ machine_id, host: routeHost, surface }) => JSON.stringify([machine_id, routeHost, surface]))).size !== conversationRoutes.length) throw invalidConfiguration();
    const automaticReplyForwarding = adapters.filter(adapter => adapter.reply_events?.enabled).flatMap(adapter => targets.filter(target => target.adapter_id === adapter.id)
      .map(target => ({ binding_id: target.binding_id, owner_sender_allowlist: [...adapter.reply_events.ownerSenderAllowlist], ttl_ms: 86400000 })));
    const channelWindows = boundedList(configuration.channel_windows ?? [], 256, 0).map(entry => {
      assertExactKeys(entry, ["channel", "component", "window_type", "window_id", "binding_id"], "聊天窗口");
      const bindingId = requireText(entry.binding_id, "binding_id", 128);
      const target = targets.find(candidate => candidate.binding_id === bindingId);
      if (!target || !["qq", "wechat"].includes(entry.channel) || target.host !== entry.channel || !["private", "group"].includes(entry.window_type)
        || target.surface !== entry.window_type) throw invalidConfiguration();
      const windowId = requireText(entry.window_id, "window_id", 256);
      if (entry.channel === "qq" && !/^[1-9]\d{0,19}$/.test(windowId)) throw invalidConfiguration();
      return { channel: entry.channel, component: requireText(entry.component, "component", 64), window_type: entry.window_type, window_id: windowId, binding_id: bindingId };
    });
    const ownerWindowSources = ownerWindowSourcesFor(channelWindows, targets, adapters);
    const statusHosts = uniqueTextList(configuration.status_hosts ?? [], "status_host", 1, 0, 64);
    if (statusHosts.some(entry => entry !== "windsurf")) throw invalidConfiguration();
    const declaredMachineId = configuration.local_machine_id === undefined ? undefined : requireText(configuration.local_machine_id, "local_machine_id", 128);
    if (declaredMachineId === "*" || declaredMachineId?.includes("\0")
      || (declaredMachineId !== undefined && addressBook && declaredMachineId !== addressBook.machineId)) throw invalidConfiguration();
    const knownMachines = new Set([...targets.map(target => target.machine_id), ...principals.map(principal => principal.identity.machine_id)]);
    const localMachineId = declaredMachineId ?? addressBook?.machineId ?? (knownMachines.size === 1 ? knownMachines.values().next().value : null);
    const catLinkOutbound = catLinkOutboundConfiguration(configuration.catlink_outbound, targets, adapters, principals, localMachineId);
    const multiRecipient = configuration.multi_recipient_enabled ?? false;
    if (typeof multiRecipient !== "boolean" || (multiRecipient && localMachineId === null)) throw invalidConfiguration();
    return { host, port, deliveryTimeoutMs, targets, principals, adapters, replyForwarding, conversationRoutes, automaticReplyForwarding,
      channelWindows, windowIngressEnabled, ownerWindowSources, statusHosts, addressBook, localMachineId, multiRecipient, catLinkOutbound };
  } catch {
    throw invalidConfiguration();
  }
}

function prepareBoardRuntimeOptions(value, configuration, directory, relayConfiguration) {
  if (value === undefined) return null;
  assertExactKeys(value, ["enabled", "open", "principalIds", "superAdminIdentities", "allowedUploadRoots", "peerMachineIds", "fileBundlePeers",
    "notifyLocalMember", "autoNotifyLocalMembers", "syncIntervalMs", "notifyIntervalMs"], "私有交流板配置");
  if (value.enabled === false) return null;
  const autoNotifyLocalMembers = value.autoNotifyLocalMembers === undefined ? false : value.autoNotifyLocalMembers;
  if (value.enabled !== true || (value.open !== undefined && typeof value.open !== "function") ||
    (value.notifyLocalMember !== undefined && typeof value.notifyLocalMember !== "function") ||
    typeof autoNotifyLocalMembers !== "boolean" ||
    (autoNotifyLocalMembers && value.notifyLocalMember !== undefined) ||
    !configuration.addressBook) throw invalidConfiguration();
  const principalIds = uniqueTextList(value.principalIds, "交流板连接授权", MAX_ENTRIES, 1, 128);
  if (principalIds.some(id => !configuration.principals.some(principal => principal.id === id &&
    isAuthorizedBoardPrincipal(principal, configuration.localMachineId)))) throw invalidConfiguration();
  const superAdminIdentities = boundedList(value.superAdminIdentities ?? [], MAX_ENTRIES, 0).map(identity => {
    assertExactKeys(identity, IDENTITY_FIELDS, "交流板管理员");
    if (IDENTITY_FIELDS.some(field => typeof identity[field] !== "string" || identity[field] === "*" ||
      identity[field] !== identity[field].trim() || /[\u0000-\u001f\u007f]/u.test(identity[field]))) throw invalidConfiguration();
    return Object.freeze(normalizeIdentity(identity));
  });
  if (new Set(superAdminIdentities.map(identityKey)).size !== superAdminIdentities.length) throw invalidConfiguration();
  const allowedUploadRoots = uniqueTextList(value.allowedUploadRoots ?? [], "交流板上传根", 32, 0, 32768).map(path => {
    if (!isAbsolute(path) || path !== path.trim() || /[\u0000-\u001f\u007f]/u.test(path)) throw invalidConfiguration();
    return resolve(path);
  });
  const pathKey = path => process.platform === "win32" ? path.toLowerCase() : path;
  if (new Set(allowedUploadRoots.map(pathKey)).size !== allowedUploadRoots.length) throw invalidConfiguration();
  const peers = relayConfiguration?.peers ?? new Map();
  const peerMachines = uniqueTextList(value.peerMachineIds ?? [], "交流板同步机器", 16, 0, 128);
  const fileBundlePeers = new Set(uniqueTextList(value.fileBundlePeers ?? [], "交流板附件同步机器", 16, 0, 128));
  if (peerMachines.some(id => !peers.has(id)) || [...fileBundlePeers].some(id => !peerMachines.includes(id))) throw invalidConfiguration();
  const peerCapabilities = new Map(peerMachines.map(id => [id, Object.freeze({
    known: true,
    allow_file_bundle: fileBundlePeers.has(id) && relayConfiguration?.transport.bundleEnabled !== false &&
      typeof relayConfiguration?.transport.sendBundle === "function",
  })]));
  const hasLocalNotifier = typeof value.notifyLocalMember === "function" || autoNotifyLocalMembers;
  const syncIntervalMs = value.syncIntervalMs === undefined ? undefined : requireInteger(value.syncIntervalMs, "交流板同步间隔", 10, 3_600_000);
  const notifyIntervalMs = value.notifyIntervalMs === undefined ? (peerMachines.length > 0 && !hasLocalNotifier ? 0 : undefined) :
    requireInteger(value.notifyIntervalMs, "交流板提醒间隔", 0, 3_600_000);
  if (notifyIntervalMs > 0 && notifyIntervalMs < 10) throw invalidConfiguration();
  return { open: value.open, principalIds, privateRoot: directory, boardRoot: join(directory, "boards"),
    superAdminIdentities: Object.freeze(superAdminIdentities), allowedUploadRoots: Object.freeze(allowedUploadRoots),
    peerMachines: Object.freeze(peerMachines), peerCapabilitiesProvider: id => peerCapabilities.get(id) ?? null,
    notifyLocalMember: value.notifyLocalMember, autoNotifyLocalMembers, syncIntervalMs, notifyIntervalMs };
}

function prepareEventRuntimeOptions(value, configuration) {
  if (value === undefined) return null;
  assertExactKeys(value, ["enabled", "principalIds", "allowedFileRoots", "githubApiBaseUrl", "githubAuthProfiles",
    "githubFetch", "ghTokenReader", "tickMs", "maxPendingPerSub", "maxSubscriptionsPerOwner"], "事件订阅配置");
  if (value.enabled === false) return null;
  if (value.enabled !== true || !configuration.addressBook) throw invalidConfiguration();
  const principalIds = uniqueTextList(value.principalIds, "事件订阅连接授权", MAX_ENTRIES, 1, 128);
  if (principalIds.some(id => !configuration.principals.some(principal => principal.id === id &&
    isAuthorizedBoardPrincipal(principal, configuration.localMachineId)))) throw invalidConfiguration();
  const allowedFileRoots = uniqueTextList(value.allowedFileRoots ?? [], "事件监听白名单根目录", 32, 0, 32768).map(rootPath => {
    if (!isAbsolute(rootPath) || rootPath !== rootPath.trim() || /[\u0000-\u001f\u007f]/u.test(rootPath)) throw invalidConfiguration();
    return resolve(rootPath);
  });
  const pathKey = item => process.platform === "win32" ? item.toLowerCase() : item;
  if (new Set(allowedFileRoots.map(pathKey)).size !== allowedFileRoots.length) throw invalidConfiguration();
  let githubAuthProfiles = new Map();
  if (value.githubAuthProfiles instanceof Map) {
    githubAuthProfiles = new Map(value.githubAuthProfiles);
  } else if (value.githubAuthProfiles && typeof value.githubAuthProfiles === "object" && !Array.isArray(value.githubAuthProfiles)) {
    githubAuthProfiles = new Map(Object.entries(value.githubAuthProfiles));
  } else if (value.githubAuthProfiles !== undefined) {
    throw invalidConfiguration();
  }
  const githubApiBaseUrl = value.githubApiBaseUrl === undefined ? undefined : requireText(value.githubApiBaseUrl, "githubApiBaseUrl", 2048);
  const tickMs = value.tickMs === undefined ? 500 : requireInteger(value.tickMs, "事件调度间隔", 10, 5000);
  const maxPendingPerSub = value.maxPendingPerSub === undefined ? 256 : requireInteger(value.maxPendingPerSub, "每订阅待发上限", 1, 256);
  const maxSubscriptionsPerOwner = value.maxSubscriptionsPerOwner === undefined ? 64 : requireInteger(value.maxSubscriptionsPerOwner, "每对话订阅上限", 1, 64);
  return {
    principalIds,
    allowedFileRoots: Object.freeze(allowedFileRoots),
    githubApiBaseUrl,
    githubAuthProfiles,
    githubFetch: value.githubFetch,
    ghTokenReader: value.ghTokenReader,
    tickMs,
    maxPendingPerSub,
    maxSubscriptionsPerOwner,
  };
}

function prepareQqOfflineAlertOptions(value) {
  if (value === undefined) return { enabled: true, options: {}, maintenanceSink: null };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidConfiguration();
  assertExactKeys(value, [
    "enabled",
    "failureThreshold",
    "minOfflineDurationMs",
    "durationFailureFloor",
    "alertCooldownMs",
    "onAlert",
    "onRecovered",
    "target",
    "send",
    "now",
  ], "QQ持续离线告警配置");
  const enabled = value.enabled === undefined ? true : value.enabled;
  if (typeof enabled !== "boolean") throw invalidConfiguration();
  if (!enabled) return { enabled: false, options: {}, maintenanceSink: null };
  if ((value.onAlert !== undefined && typeof value.onAlert !== "function")
    || (value.onRecovered !== undefined && typeof value.onRecovered !== "function")
    || (value.now !== undefined && typeof value.now !== "function")) {
    throw invalidConfiguration();
  }
  let maintenanceSink = null;
  if (value.target !== undefined || value.send !== undefined) {
    if (value.target === undefined || typeof value.send !== "function") throw invalidConfiguration();
    maintenanceSink = createSafeLocalMaintenanceAlertSink({ target: value.target, send: value.send });
  }
  const options = {
    ...(value.failureThreshold === undefined ? {} : { failureThreshold: value.failureThreshold }),
    ...(value.minOfflineDurationMs === undefined ? {} : { minOfflineDurationMs: value.minOfflineDurationMs }),
    ...(value.durationFailureFloor === undefined ? {} : { durationFailureFloor: value.durationFailureFloor }),
    ...(value.alertCooldownMs === undefined ? {} : { alertCooldownMs: value.alertCooldownMs }),
    ...(value.now === undefined ? {} : { now: value.now }),
    ...(value.onAlert === undefined ? {} : { userOnAlert: value.onAlert }),
    ...(value.onRecovered === undefined ? {} : { onRecovered: value.onRecovered }),
  };
  new QqOfflineMonitor(options);
  return { enabled: true, maintenanceSink, options };
}

function prepareReplyOverdueAlertOptions(value, localMachineId) {
  if (value === false) return null;
  const options = value ?? {};
  assertExactKeys(options, ["enabled", "pollIntervalMs", "overdueMs", "doneGraceMs", "maxAgeMs", "maxAlertsPerTick", "statusTimeoutMs", "onError"], "回复超期提醒配置");
  const { enabled = true, pollIntervalMs = DEFAULT_OVERDUE_POLL_INTERVAL_MS, onError: alertOnError, ...thresholdInput } = options;
  if (typeof enabled !== "boolean") throw invalidConfiguration();
  if (alertOnError !== undefined && typeof alertOnError !== "function") throw invalidConfiguration();
  if (!enabled || !localMachineId) return null;
  requireInteger(pollIntervalMs, "pollIntervalMs", 100, 86_400_000);
  return { pollIntervalMs, thresholds: normalizeReplyOverdueThresholds(thresholdInput), ...(alertOnError ? { onError: alertOnError } : {}) };
}

export async function startLiveFromConfig({ configPath, stateDir, endpointFile, onError = () => {}, factories = {}, recoverTerminated = false, relay, boards, events, qqOfflineAlert, replyOverdueAlert }) {
  let configuration;
  let relayConfiguration;
  let boardConfiguration;
  let eventConfiguration;
  let qqOfflineAlertConfiguration;
  let replyOverdueConfiguration;
  let directory;
  try {
    requireText(configPath, "configPath", 32768);
    directory = resolve(requireText(stateDir, "stateDir", 32768));
    if (typeof onError !== "function" || typeof recoverTerminated !== "boolean") throw invalidConfiguration();
    assertExactKeys(factories, [...ADAPTER_KINDS], "接入工厂");
    if (Object.values(factories).some(factory => typeof factory !== "function")) throw invalidConfiguration();
    configuration = await readConfiguration(configPath);
    relayConfiguration = prepareCoreRelay(relay, configuration.localMachineId);
    boardConfiguration = prepareBoardRuntimeOptions(boards, configuration, directory, relayConfiguration);
    eventConfiguration = prepareEventRuntimeOptions(events, configuration);
    qqOfflineAlertConfiguration = prepareQqOfflineAlertOptions(qqOfflineAlert);
    replyOverdueConfiguration = prepareReplyOverdueAlertOptions(replyOverdueAlert, configuration.localMachineId);
    if (relayConfiguration && (configuration.adapters.some(entry => entry.id === CORE_RELAY_ADAPTER) ||
      relayConfiguration.routes.some(route => configuration.conversationRoutes.some(existing =>
        ["machine_id", "host", "surface"].every(field => existing[field] === route[field]))))) throw invalidConfiguration();
  } catch {
    throw invalidConfiguration();
  }
  const lease = await acquireRuntimeLease({ configPath, stateDir: directory, endpointFile, recoverTerminated });
  const adapters = new Map();
  const ownedAdapters = new Set();
  const externalAdapters = new Set();
  const transports = new Set();
  const windowTransports = new Map();
  const localMachineId = configuration.localMachineId;
  const machineProviders = new Map();
  const statusProvider = new HostStatusProvider({ localMachineId, machineProviders, modelTimeoutMs: 1000 });
  const hostContentProviders = Object.create(null);
  const ownerTitleProviders = new Map();
  const readOwnerSourceTitle = createOwnerSourceTitleReader({ localMachineId, principals: configuration.principals, readers: ownerTitleProviders });
  if (configuration.statusHosts.includes("windsurf")) statusProvider.providers.set("windsurf", createWindsurfDesktopStatusReader());
  let store;
  let downloadLedger;
  let core;
  let http;
  let relayBridge;
  let boardRuntime;
  let detachBoard;
  let eventHub;
  let detachEvents;
  let replyOverdueMonitor;
  const replyOverdueController = replyOverdueConfiguration ? new AbortController() : null;
  let windowIngress;
  let windowIngressNeedsSync = false;
  let closing = false;
  let closePromise;
  const scheduledLoops = [];
  const report = message => { try { onError(message); } catch {} };
  const reportReplyOverdue = message => {
    try {
      if (typeof replyOverdueConfiguration?.onError === "function") {
        Promise.resolve(replyOverdueConfiguration.onError(message)).catch(() => {});
      }
    } catch {}
  };
  const qqOfflineMonitor = qqOfflineAlertConfiguration.enabled
    ? new QqOfflineMonitor({
      ...qqOfflineAlertConfiguration.options,
      onAlert: payload => {
        report(`${payload.message}\n`);
        if (qqOfflineAlertConfiguration.maintenanceSink) {
          Promise.resolve().then(() => qqOfflineAlertConfiguration.maintenanceSink(payload)).catch(() => {});
        }
        if (qqOfflineAlertConfiguration.options.userOnAlert) {
          Promise.resolve().then(() => qqOfflineAlertConfiguration.options.userOnAlert(payload)).catch(() => {});
        }
      },
    })
    : null;
  const qqOfflineHooks = qqOfflineMonitor
    ? Object.freeze({
      onOfflineFailure: event => qqOfflineMonitor.recordOfflineFailure(event),
      onOfflineRecovered: event => qqOfflineMonitor.recordSuccess(event),
    })
    : Object.freeze({});
  const close = () => {
    if (closePromise) return closePromise;
    closing = true;
    replyOverdueController?.abort();
    for (const loop of scheduledLoops) clearInterval(loop.timer);
    const boardDrain = detachBoard?.();
    const eventDrain = detachEvents?.();
    closePromise = Promise.resolve().then(async () => {
      let failed = false;
      try { await windowIngress?.close(); } catch { failed = true; }
      if (eventHub || eventDrain) {
        const eventCleanup = await Promise.allSettled([
          Promise.resolve().then(() => typeof eventHub?.close === "function" ? eventHub.close() : undefined),
          eventDrain,
        ]);
        if (eventCleanup.some(result => result.status === "rejected")) failed = true;
      }
      if (boardRuntime || boardDrain) {
        const boardCleanup = await Promise.allSettled([
          Promise.resolve().then(() => typeof boardRuntime?.close === "function" ? boardRuntime.close() : undefined),
          boardDrain,
        ]);
        if (boardCleanup.some(result => result.status === "rejected")) failed = true;
      }
      try { await relayBridge?.close(); } catch { failed = true; }
      const stopped = await Promise.allSettled([Promise.resolve().then(() => statusProvider.close()), Promise.resolve().then(() => core?.close()), Promise.resolve().then(() => http?.close())]);
      if (stopped.some(result => result.status === "rejected")) failed = true;
      for (const cleanup of [() => Promise.all(scheduledLoops.map(loop => loop.work)), ...[...ownedAdapters].map(adapter => () => adapter.close?.()), ...[...transports].map(transport => () => transport.close()), () => downloadLedger?.close(), () => store?.close()]) {
        try { await cleanup(); } catch { failed = true; }
      }
      if (failed) throw new CoreError("shutdown_failed", "真实测试服务退出清理失败");
      await lease.release();
    });
    return closePromise;
  };
  const schedule = (intervalMs, run) => {
    const loop = { timer: null, work: null };
    loop.timer = setInterval(() => {
      if (closing || loop.work) return;
      loop.work = Promise.resolve().then(() => {
        if (!closing) return run();
      }).catch(() => {
        if (closing) return;
        report("真实测试投递、回信或窗口调度异常，正在关闭服务\n");
        void close().catch(() => report("真实测试服务退出清理失败\n"));
      }).finally(() => { loop.work = null; });
    }, intervalMs);
    loop.timer.unref();
    scheduledLoops.push(loop);
  };
  try {
    for (const entry of configuration.adapters) {
      let created;
      let windowTransport;
      if (Object.hasOwn(factories, entry.kind)) {
        created = entry.kind === "napcat_owner"
          ? await factories[entry.kind]({ ...entry }, qqOfflineHooks)
          : await factories[entry.kind]({ ...entry });
      }
      else if (entry.kind === "antigravity") {
        const transport = new AntigravityLsTransport();
        transports.add(transport);
        created = new AntigravityDeliveryAdapter({ transport });
        statusProvider.providers.set("antigravity", createAntigravityStatusReader(transport, { configured_delivery_modes: { next_model_boundary: true, when_idle: true } }));
        const summaryIndex = entry.conversation_index_file ? createAntigravitySummaryIndex({ filePath: entry.conversation_index_file }) : undefined;
        if (summaryIndex) transports.add(summaryIndex);
        let cachedAgList = { expiresAt: 0, conversations: null };
        ownerTitleProviders.set("antigravity", async (source, { signal, canList }) => {
          if (summaryIndex && !signal?.aborted) {
            const result = await withLinkedAbortSignal({ signals: [signal], timeoutMs: 1200 }, ({ signal: subSignal }) =>
              summaryIndex.find({ conversationId: source.conversation_id, signal: subSignal }).catch(() => null),
            );
            if (result?.cascade_id === source.conversation_id && typeof result.title === "string" && result.title.trim()) {
              return result.title;
            }
          }
          if (!canList || signal?.aborted) return null;
          const nowMs = Date.now();
          let conversations = cachedAgList.expiresAt > nowMs ? cachedAgList.conversations : null;
          if (!conversations) {
            const liveIndex = await transport.listContentIndex({ signal }).catch(() => null);
            if (Array.isArray(liveIndex?.conversations)) {
              conversations = liveIndex.conversations;
              cachedAgList = { expiresAt: Date.now() + 15000, conversations };
            }
          }
          const named = conversations?.find(row => row.cascade_id === source.conversation_id)?.title;
          return typeof named === "string" && named.trim() ? named : null;
        });
        hostContentProviders.antigravity = createAntigravityConversationContent(transport, { summaryIndex, getMessageForDelivery: id => {
          const delivery = store?.getDelivery(id);
          return delivery ? store.getMessage(delivery.message_id) : null;
        } });
      } else if (entry.kind === "codex_proxy") {
        const information = await stat(entry.connection_file);
        if (!information.isFile() || information.size > 65536) throw invalidConfiguration();
        const connection = JSON.parse((await readFile(entry.connection_file, "utf8")).replace(/^\uFEFF/, ""));
        assertExactKeys(connection, ["base_url", "token", "relay", "source_recovery", "status_source", "content_read_token"], "Codex控制连接");
        const sourceRecovery = Object.hasOwn(connection, "source_recovery") ? await loadCodexSourceRecovery(connection.source_recovery) : undefined;
        const transport = new CodexProxyTransport({ baseUrl: connection.base_url, token: connection.token, contentReadToken: connection.content_read_token, sourceRecovery, ...(connection.relay === undefined ? {} : { relay: connection.relay }) });
        transports.add(transport);
        created = new CodexDeliveryAdapter({ transport });
        const codexStatus = connection.status_source === undefined ? undefined : await loadCodexStatusSource(connection.status_source);
        if (codexStatus) statusProvider.providers.set("codex", createCodexStatusReader({
          ...codexStatus, configured_delivery_modes: { next_model_boundary: true, when_idle: true },
        }));
        if (connection.content_read_token !== undefined) {
          hostContentProviders.codex = createCodexConversationContent(transport, { inspectThread: codexStatus?.inspectThread });
          let cachedCodexList = { expiresAt: 0, threads: null };
          ownerTitleProviders.set("codex", async (source, { signal, canList }) => {
            if (typeof codexStatus?.inspectThread === "function" && !signal?.aborted) {
              const inspected = await codexStatus.inspectThread(source.conversation_id, { signal }).catch(() => null);
              const directTitle = inspected?.title ?? inspected?.thread?.title;
              if (typeof directTitle === "string" && directTitle.trim()) return directTitle;
            }
            if (!canList || signal?.aborted) return null;
            const nowMs = Date.now();
            let threads = cachedCodexList.expiresAt > nowMs ? cachedCodexList.threads : null;
            if (!threads) {
              const list = await transport.readHostContent("list", { limit: 50 }, { signal }).catch(() => null);
              if (Array.isArray(list?.threads) && list.threads.length <= 50) {
                threads = list.threads;
                cachedCodexList = { expiresAt: Date.now() + 15000, threads };
              }
            }
            if (!threads) return null;
            const matches = threads.filter(row => row?.thread_id === source.conversation_id);
            return matches.length === 1 ? matches[0].title : null;
          });
        }
      } else if (entry.kind === "windsurf_acp") {
        const priorWindsurfReader = statusProvider.providers.get("windsurf");
        if (priorWindsurfReader) await priorWindsurfReader.close?.().catch(() => {});
        const transport = new WindsurfAcpTransport({ maxActiveClients: entry.max_active_clients, idleTtlMs: entry.idle_ttl_ms });
        transports.add(transport);
        created = new WindsurfAcpDeliveryAdapter({
          clientForTarget: (target, ctx) => transport.clientForTarget(target, ctx),
          verifyPersistedDelivery: (target, ctx) => transport.verifyPersistedDelivery(target, ctx),
        });
        statusProvider.providers.set("windsurf", createWindsurfDesktopStatusReader({
          configured_delivery_modes: { next_model_boundary: true, when_idle: true },
          transportProbe: (target, ctx) => transport.probeStatus(target, ctx),
          timeoutMs: 8000,
          databaseTimeoutMs: 2000,
          maxRecordBytes: 524288,
          processCacheTtlMs: 5000,
          serializeDatabase: true,
        }));
        hostContentProviders.windsurf = createWindsurfConversationContent({
          transport,
          getMessageForDelivery: id => {
            const delivery = store?.getDelivery(id);
            return delivery ? store.getMessage(delivery.message_id) : null;
          },
        });
        ownerTitleProviders.set("windsurf", async (source, { signal }) => {
          if (signal?.aborted) return null;
          return hostContentProviders.windsurf.readTitle?.(source, { signal }).catch(() => null) ?? null;
        });
      } else {
        const transport = new NapcatMcpTransport({ baseUrl: entry.base_url, conversationId: entry.conversation_id });
        transports.add(transport);
        windowTransport = transport;
        created = new NapcatOwnerAdapter({ transport, routeKey: entry.route_key, replyHint: entry.reply_hint, conversationId: entry.conversation_id,
          readSourceTitle: readOwnerSourceTitle,
          ...qqOfflineHooks,
          ...(entry.allowed_attachment_roots === undefined ? {} : { allowedAttachmentRoots: entry.allowed_attachment_roots }),
          ...(entry.max_attachment_bytes === undefined ? {} : { maxAttachmentBytes: entry.max_attachment_bytes }),
          ...(entry.max_attachments_per_message === undefined ? {} : { maxAttachmentsPerMessage: entry.max_attachments_per_message }),
          ...(entry.reply_events === undefined ? {} : { replyEvents: { ...entry.reply_events, callerConversationId: entry.conversation_id } }),
        });
      }
      const wrapped = created && Object.hasOwn(created, "adapter");
      const adapter = wrapped ? created.adapter : created;
      if (wrapped && created.statusReader) statusProvider.providers.set(ADAPTER_HOSTS[entry.kind], created.statusReader);
      if (wrapped && created.contentProvider) hostContentProviders[ADAPTER_HOSTS[entry.kind]] = created.contentProvider;
      if (entry.kind === "napcat_owner") windowTransports.set(entry.id,
        windowTransport ?? (wrapped ? created.windowTransport : undefined) ?? adapter?.windowTransport ?? adapter?.transport);
      if (wrapped && created.owned === false) {
        externalAdapters.add(adapter);
        ownedAdapters.delete(adapter);
      } else if (adapter && !externalAdapters.has(adapter)) ownedAdapters.add(adapter);
      if (!adapter || typeof adapter.deliver !== "function" || typeof adapter.query !== "function" || (adapter.close !== undefined && typeof adapter.close !== "function")) throw invalidConfiguration();
      adapters.set(entry.id, adapter);
    }
    const catLinkTargets = new Map();
    for (const { target, legacyAdapter } of configuration.catLinkOutbound?.routes ?? []) {
      const adapter = new CatLinkOwnerAdapter({
        target, baseUrl: configuration.catLinkOutbound.baseUrl, bearerToken: configuration.catLinkOutbound.bearerToken,
        routeKey: legacyAdapter.route_key, readSourceTitle: readOwnerSourceTitle,
        allowedAttachmentRoots: legacyAdapter.allowed_attachment_roots,
        maxAttachmentBytes: legacyAdapter.max_attachment_bytes,
        maxAttachmentsPerMessage: legacyAdapter.max_attachments_per_message,
      });
      adapters.set(target.adapter_id, adapter);
      ownedAdapters.add(adapter);
      catLinkTargets.set(target.binding_id, target);
    }
    let channelDownloadFailure = false;
    if (configuration.principals.some(principal => principal.allowed_channel_reads?.length || principal.allowed_channel_downloads?.length)) {
      try { downloadLedger = await createChannelDownloadLedger({ stateDir: join(directory, "channel-downloads") }); }
      catch {
        channelDownloadFailure = true;
        report("附件原操作记录未就绪，已停止新下载；普通消息、历史读取与状态继续可用\n");
      }
    }
    core = new CommunicationCore({ targets: configuration.targets, principals: configuration.principals, adapters, catLinkOwnerTargets: catLinkTargets, replyForwarding: configuration.replyForwarding,
      conversationRoutes: [...configuration.conversationRoutes, ...(relayConfiguration?.routes ?? [])], automaticReplyForwarding: configuration.automaticReplyForwarding,
      channelWindows: configuration.channelWindows,
      ownerWindowSources: configuration.ownerWindowSources, downloadLedger, channelDownloadFailure, autoCompleteOnReply: true,
      statusProvider, hostContentProvider: new HostConversationContent({ providers: hostContentProviders, localMachineId, machineProviders }),
      localMachineId, replyOverdueEnabled: replyOverdueConfiguration !== null,
      deliveryTimeoutMs: configuration.deliveryTimeoutMs,
      qqReplyRecentMs: 4 * 60 * 60 * 1000 });
    if (typeof core.pollReplies !== "function") throw new CoreError("startup_failed", "真实测试核心依赖尚未就绪");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    store = new MessageStore({ filePath: join(directory, "core.sqlite") });
    core.store = store;
    if (replyOverdueConfiguration) {
      try {
        replyOverdueMonitor = new ReplyOverdueMonitor({
          ...replyOverdueConfiguration.thresholds,
          store, overdueStore: store.openReplyOverdueStore(), localMachineId,
          now: () => core.nowMs(),
          deliverNotice: input => core.deliverReplyOverdueNotice(input),
          inspectTargetStatus: async (target, options) => {
            const status = await statusProvider.getStatus(target, options);
            const consumptionActivity = core.buildConsumptionActivity(target, status);
            return consumptionActivity ? { ...status, consumption_activity: consumptionActivity } : status;
          },
          onError: reportReplyOverdue,
        });
      } catch {
        reportReplyOverdue("回复超期提醒暂未就绪，普通消息投递继续可用。\n");
      }
    }
    if (configuration.addressBook) core.attachAddressBook(configuration.addressBook);
    if (configuration.multiRecipient) core.attachMessageBatches({ machineId: localMachineId });
    if (relayConfiguration) {
      const relayAttachmentRoots = relayConfiguration.allowedAttachmentRoots?.length
        ? relayConfiguration.allowedAttachmentRoots
        : (boardConfiguration?.allowedUploadRoots ?? []);
      relayBridge = attachCoreRelay(core, relayConfiguration, machineProviders, {
        stateDir: directory,
        allowedAttachmentRoots: relayAttachmentRoots,
      });
      adapters.set(CORE_RELAY_ADAPTER, relayBridge.adapter);
    }
    await core.start({ deferDispatch: Boolean(boardConfiguration || eventConfiguration) });
    if (configuration.ownerWindowSources.length) {
      if (typeof core.ingestOwnerWindowEvent !== "function") throw new CoreError("startup_failed", "窗口事件接纳依赖尚未就绪");
      windowIngress = new WindowIngressController({
        windows: configuration.ownerWindowSources.map(source => ({ ...source, transport: windowTransportFor(windowTransports.get(source.source_target.adapter_id)) })),
        getBinding: windowKey => configuration.windowIngressEnabled ? store.getChannelBinding(windowKey) : null,
        getState: windowKey => store.getChannelIngressState(windowKey),
        putState: (windowKey, state) => store.putChannelIngressState(windowKey, state),
        onEvent: (event, window) => core.ingestOwnerWindowEvent(event, { window_key: window.window_key, native_route: window.native_route }),
        onError: () => report("窗口原生捕获尚未完成，已保留原操作和游标\n"),
      });
      connectWindowManagement(core, windowIngress, configuration.ownerWindowSources, configuration.windowIngressEnabled, () => closing, report);
      windowIngressNeedsSync = true;
    }
    if (boardConfiguration) {
      const { open, principalIds, privateRoot, boardRoot, allowedUploadRoots, superAdminIdentities,
        peerMachines, peerCapabilitiesProvider, notifyLocalMember, autoNotifyLocalMembers, syncIntervalMs, notifyIntervalMs } = boardConfiguration;
      const openBoards = open ?? (await import("./board-sync.mjs")).openBoardRuntime;
      const effectiveNotifyLocalMember = notifyLocalMember
        ?? (autoNotifyLocalMembers ? createCoreBoardLocalNotifier({ core, localMachineId }) : null);
      boardRuntime = await openBoards({
        localMachineId, privateRoot, boardRoot, superAdminIdentities, allowedUploadRoots,
        openStore: create => store.openBoardStore(create, { privateRoot, allowedUploadRoots, now: () => core.nowMs() }),
        addressBookAdapter: Object.freeze({
          saveBoardForIdentity: (member, board) => core.addressBook.saveBoardForIdentity(member, board),
          listBoardsForIdentity: member => core.addressBook.listBoardsForIdentity(member),
          resolve: (principal, alias) => core.addressBook.resolve(principal, alias),
          resolveDisplayName: (receiver, peer) => core.resolveDisplayName(receiver, peer),
        }),
        relayDispatcher: restrictBoardRelayDispatcher(relayBridge?.dispatcher, peerMachines, peerCapabilitiesProvider),
        peerMachines, peerCapabilitiesProvider,
        notifyLocalMember: effectiveNotifyLocalMember, syncIntervalMs, notifyIntervalMs, now: () => core.nowMs(),
        onError: error => report(error instanceof CoreError ? error.code : "board_runtime_error"),
      });
      if (typeof boardRuntime?.invoke !== "function" || typeof boardRuntime.close !== "function" ||
        (boardRuntime.start !== undefined && typeof boardRuntime.start !== "function")) throw invalidConfiguration();
      detachBoard = core.attachBoardEntry({ invoke: invocation => boardRuntime.invoke(invocation), principalIds });
      await boardRuntime.start?.();
    }
    if (eventConfiguration) {
      const eventStore = store.openEventStore(createEventStore, { now: () => core.nowMs() });
      const githubProvider = createGithubProvider({
        ...(eventConfiguration.githubApiBaseUrl ? { apiBaseUrl: eventConfiguration.githubApiBaseUrl } : {}),
        ...(eventConfiguration.githubFetch ? { fetchImpl: eventConfiguration.githubFetch } : {}),
        ...(eventConfiguration.ghTokenReader ? { ghTokenReader: eventConfiguration.ghTokenReader } : {}),
        authProfiles: eventConfiguration.githubAuthProfiles,
        now: () => core.nowMs(),
      });
      const localFileProvider = createLocalFileProvider({
        allowedRoots: eventConfiguration.allowedFileRoots,
        now: () => core.nowMs(),
      });
      const localEventProvider = createLocalEventProvider();
      const timerProvider = createTimerProvider({ now: () => core.nowMs() });
      const providers = new Map([
        ["github", githubProvider],
        ["local_file", localFileProvider],
        ["local_event", localEventProvider],
        ["timer", timerProvider],
      ]);

      const matchPrincipalForOwner = (principal, ownerIdentity) => {
        if (!principal) return null;
        if (!principal.caller_scope) {
          return identityKey(principal.identity) === identityKey(ownerIdentity) ? principal : null;
        }
        if (principal.caller_scope.machine_id === ownerIdentity.machine_id
          && principal.caller_scope.host === ownerIdentity.host
          && principal.caller_scope.surface === ownerIdentity.surface) {
          return { ...principal, identity: normalizeIdentity(ownerIdentity) };
        }
        return null;
      };

      const isEventAuthorizedPrincipal = principalId =>
        typeof principalId === "string" && eventConfiguration.principalIds.includes(principalId);

      const principalForOwner = (ownerIdentity, options = {}) => {
        const hasExplicitPrincipal = Boolean(options && (Object.hasOwn(options, "principal") || Object.hasOwn(options, "principalId")));
        const explicitId = options?.principal?.id ?? options?.principalId ?? null;
        if (explicitId !== null) {
          if (!isEventAuthorizedPrincipal(explicitId)) return null;
          const configured = configuration.principals.find(p => p.id === explicitId);
          return matchPrincipalForOwner(configured, ownerIdentity);
        }
        if (hasExplicitPrincipal && options?.principal !== undefined) return null;
        const authorizedPrincipals = configuration.principals.filter(p => isEventAuthorizedPrincipal(p.id));
        const key = identityKey(ownerIdentity);
        const exact = authorizedPrincipals.find(p => !p.caller_scope && identityKey(p.identity) === key);
        if (exact) return exact;
        const scoped = authorizedPrincipals.find(p => p.caller_scope
          && p.caller_scope.machine_id === ownerIdentity.machine_id
          && p.caller_scope.host === ownerIdentity.host
          && p.caller_scope.surface === ownerIdentity.surface);
        return scoped ? { ...scoped, identity: normalizeIdentity(ownerIdentity) } : null;
      };

      const resolveEventTargets = (caller, rawTargets, options = {}) => {
        const ownerPrincipal = principalForOwner(caller, options);
        if (!ownerPrincipal) throw new CoreError("forbidden", "当前对话未获事件订阅授权");
        const resolved = [];
        const seen = new Set();
        for (const item of rawTargets) {
          let target;
          if (typeof item === "string") {
            const entry = core.addressBook.resolve(ownerPrincipal, item);
            if (entry.entry_kind === "board") {
              target = { kind: "board", board: normalizeBoardAddress(entry.target, localMachineId) };
            } else if (entry.entry_kind === "contact") {
              if (!LOCAL_MODEL_HOSTS.has(entry.target.host)) {
                throw new CoreError("invalid_input", "事件订阅目标目前支持模型对话或交流板，暂不支持直接发往外部人类聊天窗口");
              }
              if (entry.target.machine_id !== localMachineId) {
                throw new CoreError("invalid_input", "事件订阅对话目标当前仅支持本机对话；跨机提醒请指向跨机交流板或在目标机器上订阅");
              }
              target = { kind: "conversation", identity: normalizeIdentity(entry.target) };
            } else {
              throw new CoreError("contact_group_not_direct_target", "通讯录分组不能直接作为事件订阅目标");
            }
          } else if (item && typeof item === "object" && !Array.isArray(item)) {
            if (Object.hasOwn(item, "contact")) {
              assertExactKeys(item, ["contact"], "联系人别名目标");
              const entry = core.addressBook.resolve(ownerPrincipal, item.contact);
              if (entry.entry_kind === "board") {
                target = { kind: "board", board: normalizeBoardAddress(entry.target, localMachineId) };
              } else if (entry.entry_kind === "contact") {
                if (!LOCAL_MODEL_HOSTS.has(entry.target.host)) {
                  throw new CoreError("invalid_input", "事件订阅目标目前支持模型对话或交流板，暂不支持直接发往外部人类聊天窗口");
                }
                if (entry.target.machine_id !== localMachineId) {
                  throw new CoreError("invalid_input", "事件订阅对话目标当前仅支持本机对话；跨机提醒请指向跨机交流板或在目标机器上订阅");
                }
                target = { kind: "conversation", identity: normalizeIdentity(entry.target) };
              } else {
                throw new CoreError("contact_group_not_direct_target", "通讯录分组不能直接作为事件订阅目标");
              }
            } else if (Object.hasOwn(item, "board_id")) {
              target = { kind: "board", board: normalizeBoardAddress(item, localMachineId) };
            } else {
              assertExactKeys(item, ["machine_id", "host", "surface", "conversation_id"], "事件目标对话");
              const identity = normalizeIdentity({
                machine_id: item.machine_id ?? localMachineId,
                host: item.host,
                surface: item.surface ?? "desktop",
                conversation_id: item.conversation_id,
              });
              if (!LOCAL_MODEL_HOSTS.has(identity.host)) {
                throw new CoreError("invalid_input", "事件订阅目标目前支持模型对话或交流板");
              }
              if (identity.machine_id !== localMachineId) {
                throw new CoreError("invalid_input", "事件订阅对话目标当前仅支持本机对话；跨机提醒请指向跨机交流板或在目标机器上订阅");
              }
              target = { kind: "conversation", identity };
            }
          } else {
            throw new CoreError("invalid_input", "事件目标格式无效");
          }
          const dedupe = target.kind === "board"
            ? `board:${target.board.machine_id}:${target.board.board_id}`
            : `conv:${identityKey(target.identity)}`;
          if (!seen.has(dedupe)) {
            seen.add(dedupe);
            resolved.push(target);
          }
        }
        return resolved;
      };

      const verifyEventTargetPermission = (ownerIdentity, target, options = {}) => {
        const ownerPrincipal = principalForOwner(ownerIdentity, options);
        if (!ownerPrincipal || !isEventAuthorizedPrincipal(ownerPrincipal.id)) return false;
        if (target?.kind === "board") {
          return Boolean(boardRuntime) && core.canUseBoardTool(ownerPrincipal.id);
        }
        if (target?.kind === "conversation") {
          const dest = target.identity;
          if (!dest || dest.machine_id !== localMachineId || !LOCAL_MODEL_HOSTS.has(dest.host)) return false;
          if (identityKey(dest) === identityKey(ownerIdentity)) return true;
          const byScope = ownerPrincipal.allowed_target_scopes?.some(scope =>
            scope.machine_id === dest.machine_id && scope.host === dest.host && scope.surface === dest.surface);
          if (byScope) return true;
          const exactTarget = configuration.targets.find(t => identityKey(t) === identityKey(dest));
          return Boolean(exactTarget && ownerPrincipal.allowed_targets.includes(exactTarget.binding_id));
        }
        return false;
      };

      const verifyEventEmitterPermission = ({ caller, context }) => {
        if (!caller || caller.machine_id !== localMachineId) return false;
        const options = context && Object.hasOwn(context, "principal")
          ? { principal: context.principal, principalId: context.principal?.id ?? null }
          : {};
        const emitterPrincipal = principalForOwner(caller, options);
        return Boolean(emitterPrincipal && isEventAuthorizedPrincipal(emitterPrincipal.id));
      };

      eventHub = new EventHub({
        store: eventStore,
        localMachineId,
        providers,
        matcher: { validateMatchRule, evaluateMatch },
        resolveTargets: resolveEventTargets,
        verifyTargetPermission: verifyEventTargetPermission,
        verifyEmitPermission: verifyEventEmitterPermission,
        deliverConversation: async ({ subscription, target, dedupeKey, text, deliveryPolicy, originChannel, sourceRef, expiresAt, coreMessageId, reconcileOnly, signal }) =>
          core.deliverEventNotification({
            localMachineId,
            subscriptionId: subscription.subscription_id,
            target,
            dedupeKey,
            text,
            deliveryPolicy,
            originChannel,
            sourceRef,
            expiresAt,
            coreMessageId,
            reconcileOnly,
            signal,
          }),
        deliverBoard: async ({ subscription, board, clientPostId, body, reconcileOnly, signal }) => {
          if (reconcileOnly) return { outcome: "expired", error: "expired_before_dispatch" };
          if (!boardRuntime) return { outcome: "failed", permanent: true, error: "board_unavailable" };
          try {
            const res = await boardRuntime.invoke({
              action: "post",
              actorIdentity: Object.freeze(normalizeIdentity(subscription.owner)),
              board: Object.freeze(board),
              params: { body, client_post_id: clientPostId },
              signal,
            });
            return { outcome: "accepted", seq: res?.seq };
          } catch (error) {
            const code = error instanceof CoreError ? error.code : "board_post_failed";
            const permanent = ["board_not_found", "board_archived", "forbidden", "invalid_input", "board_post_conflict"].includes(code);
            return { outcome: permanent ? "failed" : "retry", ...(permanent ? { permanent: true } : {}), retry_after_ms: permanent ? 0 : 2500, error: code };
          }
        },
        onError: message => report(message),
        now: () => core.nowMs(),
        tickMs: eventConfiguration.tickMs,
        maxPendingPerSub: eventConfiguration.maxPendingPerSub,
        maxSubscriptionsPerOwner: eventConfiguration.maxSubscriptionsPerOwner,
      });

      detachEvents = core.attachEventEntry({
        invoke: (ctx, input) => eventHub.invoke(ctx, input),
        principalIds: eventConfiguration.principalIds,
        listAddressBookEntries: ownerKey => eventHub.listAddressBookEntries(ownerKey),
      });
      eventHub.start();
    }
    if (boardConfiguration || eventConfiguration) {
      core.dispatchPending().catch(() => {});
    }
    http = await createMcpHttpServer({ core, principals: configuration.principals, host: configuration.host, port: configuration.port });
    await lease.setUrl(http.url);
    relayBridge?.start();
    schedule(250, () => core.dispatchPending());
    schedule(1000, () => core.pollReplies());
    if (replyOverdueMonitor) schedule(replyOverdueConfiguration.pollIntervalMs, async () => {
      try { await replyOverdueMonitor.scanOnce({ signal: replyOverdueController.signal }); }
      catch { reportReplyOverdue("交流核心本轮回复超期检查未完成。\n"); }
    });
    if (windowIngress) schedule(1000, async () => {
      if (windowIngressNeedsSync) {
        windowIngressNeedsSync = false;
        await windowIngress.start();
      }
      if (!closing) await windowIngress.poll();
    });
    return { url: http.url, address: http.address, close, core, ...(windowIngress ? { windowIngress } : {}),
      ...(relayBridge ? { relayDispatcher: relayBridge.dispatcher } : {}),
      ...(eventHub ? { eventHub } : {}),
      ...(replyOverdueMonitor ? { replyOverdueMonitor } : {}),
      ...(qqOfflineMonitor ? { qqOfflineMonitor } : {}) };
  } catch {
    await close().catch(() => {});
    throw new CoreError("startup_failed", "真实测试服务启动失败，请核对配置、状态目录和本机依赖");
  }
}
