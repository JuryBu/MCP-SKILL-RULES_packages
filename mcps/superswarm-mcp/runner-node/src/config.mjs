/**
 * SuperSwarm MCP Runner 配置加载与边界校验。
 * 私有运行态统一收口于 SUPERSWARM_DATA_ROOT（默认 ~/.codex-toolkit/superswarm），
 * 严禁硬编码单机绝对路径、公网 IP 或固定物理主机。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULTS,
  MACHINE_ROLES,
  PORT_RANGES,
  PROVIDERS,
  SLOT_STATES,
} from './constants.mjs';

/**
 * 默认私有运行数据根目录。
 */
export function resolveDataRoot(overrideRoot) {
  const raw = overrideRoot || process.env.SUPERSWARM_DATA_ROOT;
  if (raw && String(raw).trim()) {
    return path.resolve(String(raw).trim());
  }
  return path.join(os.homedir(), '.codex-toolkit', 'superswarm');
}

/**
 * 轻量 TOML 子集解析器（仅解析 runner 所需扁平节与数组，零第三方依赖）。
 * 支持 [section]、[[slots]]、字符串、整数、浮点、布尔与单行/跨行字符串数组。
 */
export function parseSimpleToml(text) {
  const root = {};
  let currentTarget = root;
  const lines = String(text || '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = stripTomlComment(lines[i]).trim();
    if (!line) continue;

    if (line.startsWith('[[') && line.endsWith(']]')) {
      const arrayKey = line.slice(2, -2).trim();
      if (!Array.isArray(root[arrayKey])) {
        root[arrayKey] = [];
      }
      const item = {};
      root[arrayKey].push(item);
      currentTarget = item;
      continue;
    }

    if (line.startsWith('[') && line.endsWith(']')) {
      const sectionKey = line.slice(1, -1).trim();
      if (!root[sectionKey] || typeof root[sectionKey] !== 'object' || Array.isArray(root[sectionKey])) {
        root[sectionKey] = {};
      }
      currentTarget = root[sectionKey];
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let valStr = line.slice(eqIdx + 1).trim();
    if (!key) continue;

    // 兼容跨行数组（如与 superswarm-core 共用 config.toml 时的多行 logical_ingress_urls）
    if (valStr.startsWith('[') && !hasBalancedBrackets(valStr)) {
      const acc = [valStr];
      while (i + 1 < lines.length && !hasBalancedBrackets(acc.join(' '))) {
        i += 1;
        const nextClean = stripTomlComment(lines[i]).trim();
        if (nextClean) acc.push(nextClean);
      }
      valStr = acc.join(' ');
    }

    currentTarget[key] = parseTomlValue(valStr);
  }
  return root;
}

function hasBalancedBrackets(str) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (!inSingle && !inDouble) {
      if (ch === '[') depth += 1;
      else if (ch === ']') depth -= 1;
    }
  }
  return depth === 0;
}

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+$/.test(raw)) return Number.parseInt(raw, 10);
  if (/^-?\d+\.\d+$/.test(raw)) return Number.parseFloat(raw);
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    if (raw.startsWith('"')) {
      try {
        return JSON.parse(raw);
      } catch {
        return raw.slice(1, -1);
      }
    }
    return raw.slice(1, -1);
  }
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let buf = '';
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (escaped) {
        buf += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\' && inDouble) {
        buf += ch;
        escaped = true;
        continue;
      }
      if (ch === '"' && !inSingle) inDouble = !inDouble;
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      if (ch === ',' && !inSingle && !inDouble) {
        if (buf.trim()) items.push(parseTomlValue(buf.trim()));
        buf = '';
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) items.push(parseTomlValue(buf.trim()));
    return items;
  }
  return raw;
}

/**
 * 检测本机可用 Chrome 可执行文件路径（支持环境变量覆盖）。
 */
export function detectChromeExecutable(explicitPath) {
  if (explicitPath && String(explicitPath).trim()) {
    return String(explicitPath).trim();
  }
  const envChrome = process.env.SUPERSWARM_CHROME_PATH;
  if (envChrome && envChrome.trim()) {
    return envChrome.trim();
  }
  const candidates = process.platform === 'win32'
    ? [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ]
    : [
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

/**
 * 校验端口号是否落入允许区间且未撞禁止端口。
 */
export function validatePortInRange(port, minPort, maxPort, label, allowCustom = false) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${label} 端口非法：${port}`);
  }
  if (PORT_RANGES.FORBIDDEN_PORTS.includes(n)) {
    throw new Error(`${label} 端口 ${n} 命中禁止避让端口表（9222/19222/19877/19878）`);
  }
  if (!allowCustom && (n < minPort || n > maxPort)) {
    throw new Error(`${label} 端口 ${n} 超出契约允许区间 [${minPort}, ${maxPort}]`);
  }
  return n;
}

/**
 * 校验并标准化逻辑入口地址数组。
 */
export function normalizeIngressUrls(urls, allowHttpLocalhost = false) {
  const list = Array.isArray(urls)
    ? urls
    : typeof urls === 'string'
      ? urls.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  const normalized = [];
  for (const raw of list) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`逻辑入口 URL 非法：${raw}`);
    }
    const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (parsed.protocol !== 'https:' && !(allowHttpLocalhost && parsed.protocol === 'http:' && isLoopback)) {
      throw new Error(`逻辑入口仅允许 https 协议（测试回环需显式允许）：${raw}`);
    }
    normalized.push(parsed.toString().replace(/\/+$/, ''));
  }
  return normalized;
}

/**
 * 校验并标准化槽位定义（保证匿名 slot_id 与独立 CDP 端口无冲突）。
 * 若共用配置文件中包含其他平台（如 dot）槽位，自动仅保留 gemini_web 槽位。
 */
export function normalizeSlots(rawSlots, {
  dataRoot,
  allowCustomPorts = false,
  keepWarmSlots = DEFAULTS.KEEP_WARM_SLOTS,
} = {}) {
  const filteredInput = Array.isArray(rawSlots)
    ? rawSlots.filter((item) => !item?.provider || item.provider === PROVIDERS.GEMINI_WEB)
    : [];
  const input = filteredInput.length > 0
    ? filteredInput
    : [
        { slot_id: 'gemini-1', cdp_port: PORT_RANGES.CDP_MIN, keep_warm: true },
        { slot_id: 'gemini-2', cdp_port: PORT_RANGES.CDP_MIN + 1, keep_warm: false },
      ];

  const seenIds = new Set();
  const seenPorts = new Set();
  const slots = [];

  for (let i = 0; i < input.length; i += 1) {
    const item = input[i];
    const slotId = String(item.slot_id || item.slotId || '').trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(slotId)) {
      throw new Error(`匿名槽位标识 slot_id 非法：${slotId}`);
    }
    if (seenIds.has(slotId)) {
      throw new Error(`重复的槽位标识：${slotId}`);
    }
    seenIds.add(slotId);

    const cdpPort = validatePortInRange(
      item.cdp_port ?? item.cdpPort ?? (PORT_RANGES.CDP_MIN + i),
      PORT_RANGES.CDP_MIN,
      PORT_RANGES.CDP_MAX,
      `槽位 ${slotId} CDP`,
      allowCustomPorts,
    );
    if (seenPorts.has(cdpPort)) {
      throw new Error(`槽位 ${slotId} 的 CDP 端口 ${cdpPort} 与其他槽位冲突`);
    }
    seenPorts.add(cdpPort);

    const profileDir = path.resolve(dataRoot, 'profiles', slotId);
    slots.push({
      slotId,
      provider: item.provider || PROVIDERS.GEMINI_WEB,
      cdpPort,
      profileDir,
      keepWarm: Boolean(item.keep_warm ?? item.keepWarm ?? (i < keepWarmSlots)),
      initialState: item.state || SLOT_STATES.READY,
      proxyUrl: item.proxy_url || item.proxyUrl || null,
    });
  }
  return slots;
}

/**
 * 加载完整 Runner 配置（支持文件 + 环境变量 + 调用参数三层合并）。
 */
export function loadConfig(overrides = {}) {
  const dataRoot = resolveDataRoot(overrides.dataRoot);
  const configPath = overrides.configPath || path.join(dataRoot, 'config.toml');

  let fileCfg = {};
  if (fs.existsSync(configPath)) {
    fileCfg = parseSimpleToml(fs.readFileSync(configPath, 'utf8'));
  }
  const runnerSection = fileCfg.runner || {};
  const allowHttpLocalhost = Boolean(
    overrides.allowHttpLocalhost ??
    runnerSection.allow_http_localhost ??
    (process.env.SUPERSWARM_ALLOW_HTTP_LOCALHOST === '1'),
  );
  const allowCustomPorts = Boolean(overrides.allowCustomPorts ?? runnerSection.allow_custom_ports ?? false);

  const runnerId = String(
    overrides.runnerId ||
    process.env.SUPERSWARM_RUNNER_ID ||
    runnerSection.runner_id ||
    'runner-training-1',
  ).trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(runnerId)) {
    throw new Error(`runner_id 格式非法：${runnerId}`);
  }

  const machineRole = String(
    overrides.machineRole ||
    process.env.SUPERSWARM_MACHINE_ROLE ||
    runnerSection.machine_role ||
    MACHINE_ROLES.TRAINING,
  ).trim();
  if (machineRole !== MACHINE_ROLES.TRAINING && machineRole !== MACHINE_ROLES.DEV_FALLBACK) {
    throw new Error(`machine_role 仅允许 training 或 dev_fallback，收到：${machineRole}`);
  }

  const runnerToken = String(
    overrides.runnerToken ??
    process.env.SUPERSWARM_RUNNER_TOKEN ??
    runnerSection.runner_token ??
    '',
  ).trim();

  const rawIngress =
    overrides.logicalIngressUrls ??
    process.env.SUPERSWARM_LOGICAL_INGRESS_URLS ??
    fileCfg.logical_ingress_urls ??
    runnerSection.logical_ingress_urls ??
    [];
  const logicalIngressUrls = normalizeIngressUrls(rawIngress, allowHttpLocalhost);

  const keepWarmSlots = Number(overrides.keepWarmSlots ?? runnerSection.keep_warm_slots ?? DEFAULTS.KEEP_WARM_SLOTS);
  const rawSlots = overrides.slots ?? fileCfg.runner_slots ?? fileCfg.slots ?? parseSlotsEnv(process.env.SUPERSWARM_SLOTS_JSON);
  const slots = normalizeSlots(rawSlots, { dataRoot, allowCustomPorts, keepWarmSlots });

  const localBridgePort = validatePortInRange(
    overrides.localBridgePort ??
      process.env.SUPERSWARM_LOCAL_BRIDGE_PORT ??
      runnerSection.local_bridge_port ??
      DEFAULTS.LOCAL_BRIDGE_PORT,
    PORT_RANGES.LOCAL_BRIDGE_MIN,
    PORT_RANGES.LOCAL_BRIDGE_MAX,
    '本地管理桥',
    allowCustomPorts,
  );

  const minAvailRamMb = Number(
    overrides.minAvailRamMb ??
      process.env.SUPERSWARM_MIN_AVAIL_RAM_MB ??
      runnerSection.min_avail_ram_mb ??
      DEFAULTS.MIN_AVAIL_RAM_MB,
  );
  if (!Number.isFinite(minAvailRamMb) || minAvailRamMb < 0) {
    throw new Error(`minAvailRamMb 配置非法：${minAvailRamMb}`);
  }

  const maxBrowserPages = Number(
    overrides.maxBrowserPages ??
      process.env.SUPERSWARM_MAX_BROWSER_PAGES ??
      runnerSection.max_browser_pages ??
      Math.min(DEFAULTS.MAX_BROWSER_PAGES, slots.length),
  );
  if (!Number.isInteger(maxBrowserPages) || maxBrowserPages < 1) {
    throw new Error(`maxBrowserPages 配置非法：${maxBrowserPages}`);
  }

  const coreExePath = String(
    overrides.coreExePath ??
      process.env.SUPERSWARM_CORE_EXE ??
      runnerSection.core_exe_path ??
      '',
  ).trim() || null;

  const proxyUrl = String(
    overrides.proxyUrl ??
      process.env.SUPERSWARM_PROXY_URL ??
      runnerSection.proxy_url ??
      '',
  ).trim() || null;

  const preferIpv4 = Boolean(
    overrides.preferIpv4 ??
      runnerSection.prefer_ipv4 ??
      (process.env.SUPERSWARM_PREFER_IPV4 !== '0'),
  );

  const autoApproveSandboxRunCommand = parseBooleanStrict(
    overrides.autoApproveSandboxRunCommand ??
      process.env.SUPERSWARM_AUTO_APPROVE_SANDBOX_RUN_COMMAND ??
      runnerSection.auto_approve_sandbox_run_command,
    DEFAULTS.AUTO_APPROVE_SANDBOX_RUN_COMMAND,
  );

  const autoApproveSuperswarmMcpTool = parseBooleanStrict(
    overrides.autoApproveSuperswarmMcpTool ??
      process.env.SUPERSWARM_AUTO_APPROVE_SUPERSWARM_MCP_TOOL ??
      runnerSection.auto_approve_superswarm_mcp_tool,
    DEFAULTS.AUTO_APPROVE_SUPERSWARM_MCP_TOOL,
  );

  const autoApproveBlacklistMode = parseBooleanStrict(
    overrides.autoApproveBlacklistMode ??
      process.env.SUPERSWARM_AUTO_APPROVE_BLACKLIST_MODE ??
      runnerSection.auto_approve_blacklist_mode,
    DEFAULTS.AUTO_APPROVE_BLACKLIST_MODE,
  );

  const maxAutoApprovalsPerTask = (() => {
    const raw = Number(
      overrides.maxAutoApprovalsPerTask ??
        process.env.SUPERSWARM_MAX_AUTO_APPROVALS_PER_TASK ??
        runnerSection.max_auto_approvals_per_task ??
        DEFAULTS.MAX_AUTO_APPROVALS_PER_TASK,
    );
    if (!Number.isInteger(raw) || raw < 0 || raw > 64) {
      throw new Error(`maxAutoApprovalsPerTask 配置非法（须为 0..64 整数）：${raw}`);
    }
    return raw;
  })();

  const attachmentDownloadMaxGlobalConcurrency = (() => {
    const rawVal = pickDefinedNonEmpty(
      overrides.attachmentDownloadMaxGlobalConcurrency,
      process.env.SUPERSWARM_ATTACHMENT_DOWNLOAD_MAX_GLOBAL_CONCURRENCY,
      runnerSection.attachment_download_max_global_concurrency,
      DEFAULTS.ATTACHMENT_DOWNLOAD_MAX_GLOBAL_CONCURRENCY,
    );
    if (typeof rawVal === 'boolean') {
      throw new Error(`attachmentDownloadMaxGlobalConcurrency 配置非法（不得为布尔值）：${rawVal}`);
    }
    const raw = Number(rawVal);
    if (!Number.isInteger(raw) || raw < 1 || raw > 16) {
      throw new Error(`attachmentDownloadMaxGlobalConcurrency 配置非法（须为 1..16 整数）：${raw}`);
    }
    return raw;
  })();

  const attachmentDownloadMaxLargeConcurrency = (() => {
    const rawVal = pickDefinedNonEmpty(
      overrides.attachmentDownloadMaxLargeConcurrency,
      process.env.SUPERSWARM_ATTACHMENT_DOWNLOAD_MAX_LARGE_CONCURRENCY,
      runnerSection.attachment_download_max_large_concurrency,
      Math.min(DEFAULTS.ATTACHMENT_DOWNLOAD_MAX_LARGE_CONCURRENCY, attachmentDownloadMaxGlobalConcurrency),
    );
    if (typeof rawVal === 'boolean') {
      throw new Error(`attachmentDownloadMaxLargeConcurrency 配置非法（不得为布尔值）：${rawVal}`);
    }
    const raw = Number(rawVal);
    if (!Number.isInteger(raw) || raw < 1 || raw > attachmentDownloadMaxGlobalConcurrency) {
      throw new Error(
        `attachmentDownloadMaxLargeConcurrency 配置非法（须为 1..${attachmentDownloadMaxGlobalConcurrency} 整数）：${raw}`,
      );
    }
    return raw;
  })();

  const attachmentDownloadLargeThresholdBytes = (() => {
    const rawVal = pickDefinedNonEmpty(
      overrides.attachmentDownloadLargeThresholdBytes,
      runnerSection.attachment_download_large_threshold_bytes,
      DEFAULTS.ATTACHMENT_DOWNLOAD_LARGE_THRESHOLD_BYTES,
    );
    if (typeof rawVal === 'boolean') {
      throw new Error(`attachmentDownloadLargeThresholdBytes 配置非法（不得为布尔值）：${rawVal}`);
    }
    const raw = Number(rawVal);
    if (!Number.isInteger(raw) || raw < 0) {
      throw new Error(`attachmentDownloadLargeThresholdBytes 配置非法（须为非负整数）：${raw}`);
    }
    return raw;
  })();

  const attachmentCacheTtlMs = (() => {
    const rawVal = pickDefinedNonEmpty(
      overrides.attachmentCacheTtlMs,
      runnerSection.attachment_cache_ttl_ms,
      DEFAULTS.ATTACHMENT_CACHE_TTL_MS,
    );
    if (typeof rawVal === 'boolean') {
      throw new Error(`attachmentCacheTtlMs 配置非法（不得为布尔值）：${rawVal}`);
    }
    const raw = Number(rawVal);
    if (!Number.isFinite(raw) || raw <= 0) {
      throw new Error(`attachmentCacheTtlMs 配置非法（须为正数）：${raw}`);
    }
    return raw;
  })();

  const attachmentCachePruneIntervalMs = (() => {
    const rawVal = pickDefinedNonEmpty(
      overrides.attachmentCachePruneIntervalMs,
      runnerSection.attachment_cache_prune_interval_ms,
      DEFAULTS.ATTACHMENT_CACHE_PRUNE_INTERVAL_MS,
    );
    if (typeof rawVal === 'boolean') {
      throw new Error(`attachmentCachePruneIntervalMs 配置非法（不得为布尔值）：${rawVal}`);
    }
    const raw = Number(rawVal);
    if (!Number.isFinite(raw) || raw < 0) {
      throw new Error(`attachmentCachePruneIntervalMs 配置非法（须为非负数）：${raw}`);
    }
    return raw;
  })();

  const paths = Object.freeze({
    dataRoot,
    configPath,
    profilesRoot: path.join(dataRoot, 'profiles'),
    eventsDir: path.join(dataRoot, 'events'),
    eventLogPath: path.join(dataRoot, 'events', 'runner-events.jsonl'),
    ledgerPath: path.join(dataRoot, 'runner-ledger.json'),
    attachmentsCacheDir: path.join(dataRoot, 'tmp-attachments'),
  });

  return Object.freeze({
    runnerId,
    machineRole,
    runnerToken,
    logicalIngressUrls,
    proxyUrl,
    preferIpv4,
    allowHttpLocalhost,
    allowCustomPorts,
    chromePath: detectChromeExecutable(overrides.chromePath ?? runnerSection.chrome_path),
    coreExePath,
    slots,
    minAvailRamMb,
    maxBrowserPages,
    keepWarmSlots,
    idleBrowserCloseSec: Number(overrides.idleBrowserCloseSec ?? runnerSection.idle_browser_close_sec ?? DEFAULTS.IDLE_BROWSER_CLOSE_SEC),
    keepWarmRotateIntervalSec: Number(
      overrides.keepWarmRotateIntervalSec ??
        process.env.SUPERSWARM_KEEP_WARM_ROTATE_INTERVAL_SEC ??
        runnerSection.keep_warm_rotate_interval_sec ??
        DEFAULTS.KEEP_WARM_ROTATE_INTERVAL_SEC,
    ),
    keepWarmRotateMinIdleSec: Number(
      overrides.keepWarmRotateMinIdleSec ??
        runnerSection.keep_warm_rotate_min_idle_sec ??
        DEFAULTS.KEEP_WARM_ROTATE_MIN_IDLE_SEC,
    ),
    keepWarmRotateLowRamMb: Number(
      overrides.keepWarmRotateLowRamMb ??
        runnerSection.keep_warm_rotate_low_ram_mb ??
        DEFAULTS.KEEP_WARM_ROTATE_LOW_RAM_MB,
    ),
    keepWarmRotateLowRamMinUptimeSec: Number(
      overrides.keepWarmRotateLowRamMinUptimeSec ??
        runnerSection.keep_warm_rotate_low_ram_min_uptime_sec ??
        DEFAULTS.KEEP_WARM_ROTATE_LOW_RAM_MIN_UPTIME_SEC,
    ),
    ledgerTerminalRetentionMs: Number(
      overrides.ledgerTerminalRetentionMs ??
        runnerSection.ledger_terminal_retention_ms ??
        DEFAULTS.LEDGER_TERMINAL_RETENTION_MS,
    ),
    ledgerMaxTerminalEntries: Number(
      overrides.ledgerMaxTerminalEntries ??
        runnerSection.ledger_max_terminal_entries ??
        DEFAULTS.LEDGER_MAX_TERMINAL_ENTRIES,
    ),
    ledgerPruneIntervalMs: Number(
      overrides.ledgerPruneIntervalMs ??
        runnerSection.ledger_prune_interval_ms ??
        DEFAULTS.LEDGER_PRUNE_INTERVAL_MS,
    ),
    quotaProbeIntervalSec: (() => {
      const raw = Number(
        overrides.quotaProbeIntervalSec ??
          process.env.SUPERSWARM_QUOTA_PROBE_INTERVAL_SEC ??
          runnerSection.quota_probe_interval_sec ??
          DEFAULTS.QUOTA_PROBE_INTERVAL_SEC,
      );
      if (!Number.isFinite(raw) || raw < 0) {
        throw new Error(`quotaProbeIntervalSec 配置非法：${raw}`);
      }
      return raw;
    })(),
    autoApproveSandboxRunCommand,
    autoApproveSuperswarmMcpTool,
    autoApproveBlacklistMode,
    maxAutoApprovalsPerTask,
    attachmentDownloadMaxGlobalConcurrency,
    attachmentDownloadMaxLargeConcurrency,
    attachmentDownloadLargeThresholdBytes,
    attachmentCacheTtlMs,
    attachmentCachePruneIntervalMs,
    heartbeatIntervalSec: Number(overrides.heartbeatIntervalSec ?? runnerSection.heartbeat_interval_sec ?? DEFAULTS.HEARTBEAT_INTERVAL_SEC),
    pullLeaseTimeoutMs: Number(overrides.pullLeaseTimeoutMs ?? runnerSection.pull_lease_timeout_ms ?? DEFAULTS.PULL_LEASE_TIMEOUT_MS),
    httpRequestTimeoutMs: Number(overrides.httpRequestTimeoutMs ?? runnerSection.http_request_timeout_ms ?? DEFAULTS.HTTP_REQUEST_TIMEOUT_MS),
    localBridgeHost: DEFAULTS.LOCAL_BRIDGE_HOST,
    localBridgePort,
    geminiBaseUrl: String(overrides.geminiBaseUrl ?? runnerSection.gemini_base_url ?? DEFAULTS.GEMINI_BASE_URL),
    geminiUsageUrl: String(overrides.geminiUsageUrl ?? runnerSection.gemini_usage_url ?? DEFAULTS.GEMINI_USAGE_URL),
    paths,
  });
}

function pickDefinedNonEmpty(...candidates) {
  for (const val of candidates) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'string' && val.trim() === '') continue;
    return val;
  }
  return undefined;
}

function parseBooleanStrict(raw, fallback = false) {
  if (raw === undefined || raw === null || raw === '') return Boolean(fallback);
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw === 1;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return Boolean(fallback);
}

function parseSlotsEnv(raw) {
  if (!raw || !String(raw).trim()) return undefined;
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : undefined;
  } catch (err) {
    throw new Error(`SUPERSWARM_SLOTS_JSON 解析失败：${err.message}`);
  }
}
