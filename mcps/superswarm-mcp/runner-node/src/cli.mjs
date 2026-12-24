#!/usr/bin/env node
/**
 * SuperSwarm MCP Runner 命令行入口。
 * 支持：
 * - run             启动常驻执行器与本机回环管理桥（127.0.0.1:19890..19899）
 * - login-slot <id> 独立拉起指定槽位系统 Chrome（固定 CDP 端口）供一次性人工登录留盘
 * - status            查询当前运行的本地管理桥状态
 * - probe-usage [id]  按需采样指定槽位或全部槽位 Gemini 官方用量余量并同步上报
 * - probe-memory      采样并对比实时物理可用内存（含 Windows GlobalMemoryStatusEx 交叉校验）
 * - self-check      执行配置、端口避让、浏览器路径、内存红线与 Job Object 模式只读自检
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import {
  GEMINI_MODELS,
  LEGACY_SPEED_PROMPT_PROFILES,
  SAMPLE_OUTCOMES,
  SAMPLE_SKIP_OR_ERROR_REASONS,
  SPEED_PROMPT_PROFILES,
  SPEED_SAMPLE_DEFAULTS,
  SPEED_TOKENIZER_VERSIONS,
} from './constants.mjs';
import { GatewayClient } from './http/gateway-client.mjs';
import { EventLogger } from './storage/event-logger.mjs';
import { RunnerLedger } from './storage/runner-ledger.mjs';
import { MemoryGuard, probeWin32GlobalMemoryStatusEx, sampleSystemMemory } from './system/memory-guard.mjs';
import { JobLauncher } from './system/job-launcher.mjs';
import { ChromePool } from './browser/chrome-pool.mjs';
import {
  GeminiDriver,
  normalizeEffortRequest,
  normalizeModeLabel,
  normalizeModeRequest,
  resolveRequestedGeminiModel,
} from './browser/gemini-driver.mjs';
import { GeminiSpeedSampler } from './sampling/gemini-speed-sampler.mjs';
import { buildNonCompletedSampleReport, resolveSpeedPromptVersion } from './sampling/speed-metrics.mjs';
import { LocalBridgeServer } from './control/local-bridge.mjs';
import { RunnerEngine } from './engine/runner-engine.mjs';

function parseCliArgs(argv) {
  const args = argv.slice(2);
  const command = args[0] || 'self-check';
  const rest = args.slice(1);
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const rawKey = token.slice(2);
      const eqIdx = rawKey.indexOf('=');
      if (eqIdx !== -1) {
        flags[rawKey.slice(0, eqIdx)] = rawKey.slice(eqIdx + 1);
        continue;
      }
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[rawKey] = next;
        i += 1;
      } else {
        flags[rawKey] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { command, flags, positional };
}

function buildConfigFromFlags(flags) {
  const overrides = {};
  if (flags['data-root']) overrides.dataRoot = flags['data-root'];
  if (flags['config']) overrides.configPath = flags['config'];
  if (flags['runner-id']) overrides.runnerId = flags['runner-id'];
  if (flags['role']) overrides.machineRole = flags['role'];
  if (flags['ingress']) overrides.logicalIngressUrls = flags['ingress'];
  if (flags['token']) overrides.runnerToken = flags['token'];
  if (flags['min-ram-mb']) overrides.minAvailRamMb = Number(flags['min-ram-mb']);
  if (flags['bridge-port']) overrides.localBridgePort = Number(flags['bridge-port']);
  if (flags['core-exe']) overrides.coreExePath = flags['core-exe'];
  return loadConfig(overrides);
}

async function cmdProbeMemory(config) {
  const libuvSample = sampleSystemMemory();
  const win32Sample = await probeWin32GlobalMemoryStatusEx();
  const guard = new MemoryGuard({ minAvailRamMb: config.minAvailRamMb });
  const evalRes = guard.evaluateAdmission();
  console.log(JSON.stringify({
    ok: true,
    min_avail_ram_mb: config.minAvailRamMb,
    admit_new_dispatch: evalRes.admitNewDispatch,
    memory_pressure: evalRes.memoryPressure,
    libuv_sample: libuvSample,
    win32_global_memory_status_ex: win32Sample,
  }, null, 2));
}

async function cmdSelfCheck(config) {
  const guard = new MemoryGuard({ minAvailRamMb: config.minAvailRamMb });
  const mem = guard.evaluateAdmission();
  const jobLauncher = new JobLauncher({ coreExePath: config.coreExePath });
  const coreWarning = jobLauncher.getConfigWarning();
  console.log(JSON.stringify({
    ok: true,
    runner_id: config.runnerId,
    machine_role: config.machineRole,
    data_root_exists: fs.existsSync(config.paths.dataRoot),
    chrome_exists: fs.existsSync(config.chromePath),
    job_object_mode: jobLauncher.getMode(),
    core_exe_missing_warning: coreWarning,
    runner_token_configured: Boolean(config.runnerToken),
    prefer_ipv4: config.preferIpv4,
    auto_approve_sandbox_run_command: Boolean(config.autoApproveSandboxRunCommand),
    auto_approve_superswarm_mcp_tool: Boolean(config.autoApproveSuperswarmMcpTool),
    auto_approve_blacklist_mode: Boolean(config.autoApproveBlacklistMode),
    max_auto_approvals_per_task: Number(config.maxAutoApprovalsPerTask ?? 0),
    ingress_count: config.logicalIngressUrls.length,
    local_bridge: `${config.localBridgeHost}:${config.localBridgePort}`,
    slots: config.slots.map((s) => ({
      slot_id: s.slotId,
      cdp_port: s.cdpPort,
      keep_warm: s.keepWarm,
    })),
    memory: {
      total_ram_mb: mem.totalRamMb,
      avail_ram_mb: mem.availRamMb,
      mem_load_pct: mem.memLoadPct,
      min_avail_ram_mb: mem.minAvailRamMb,
      admit_new_dispatch: mem.admitNewDispatch,
    },
  }, null, 2));
}

async function cmdStatus(config) {
  const url = `http://${config.localBridgeHost}:${config.localBridgePort}/status`;
  const resp = await fetch(url);
  const text = await resp.text();
  if (!resp.ok) {
    console.error(`查询本地桥失败：HTTP ${resp.status} ${text}`);
    process.exitCode = 1;
    return;
  }
  console.log(text);
}

async function cmdProbeUsage(config, slotId, flags = {}) {
  const allowLaunch = flags['no-launch'] ? false : true;
  const suffix = allowLaunch ? '?allowLaunch=true' : '?allowLaunch=false';
  const route = slotId
    ? `/slots/${encodeURIComponent(slotId)}/probe-usage${suffix}`
    : `/probe-usage${suffix}`;
  const url = `http://${config.localBridgeHost}:${config.localBridgePort}${route}`;

  try {
    const resp = await fetch(url, { method: 'POST' });
    const text = await resp.text();
    if (!resp.ok) {
      console.error(`触发本地桥用量采样失败：HTTP ${resp.status} ${text}`);
      process.exitCode = 1;
      return;
    }
    console.log(text);
    return;
  } catch {
    // 常驻本地桥未运行时，允许 CLI 独立按需采样一次并落盘（采完立刻关闭临时 Chrome 零残留）
  }

  const eventLogger = new EventLogger({ filePath: config.paths.eventLogPath });
  const ledger = new RunnerLedger({ ledgerPath: config.paths.ledgerPath });
  ledger.load();
  const jobLauncher = new JobLauncher({ coreExePath: config.coreExePath, eventLogger });
  const chromePool = new ChromePool({ config, jobLauncher, eventLogger });
  const driver = new GeminiDriver({ config, chromePool, eventLogger });

  const targetIds = slotId ? [slotId] : config.slots.map((s) => s.slotId);
  const results = [];
  try {
    for (const sid of targetIds) {
      const res = await driver.probeSlotUsage({
        slotId: sid,
        allowLaunch,
        closeAfterIfLaunched: true,
      });
      if (res.probed && res.quotaObservation) {
        ledger.setSlotQuota(sid, res.quotaObservation);
      }
      results.push({
        slot_id: sid,
        probed: Boolean(res.probed),
        reason: res.reason || 'ok',
        quota_observation: res.quotaObservation || ledger.getSlotQuota(sid),
      });
    }
    console.log(JSON.stringify({ ok: true, via: 'cli_standalone', results }, null, 2));
  } finally {
    await chromePool.shutdownAll().catch(() => {});
    await jobLauncher.killAll().catch(() => {});
  }
}

async function cmdProbeSpeed(config, slotId, flags = {}) {
  const targetSlotId = slotId || config.slots[0]?.slotId;
  if (!targetSlotId) {
    throw new Error('请指定槽位标识，例如：node ./src/cli.mjs probe-speed gemini-1 --model carbon');
  }
  const hasModelFlag = Object.prototype.hasOwnProperty.call(flags, 'model');
  const rawModel = hasModelFlag ? (flags['model'] === true ? '' : String(flags['model'])) : GEMINI_MODELS.CARBON;
  const resolvedModel = resolveRequestedGeminiModel(rawModel);
  if (!resolvedModel.ok) {
    throw new Error(resolvedModel.message);
  }
  const hasModeFlag = Object.prototype.hasOwnProperty.call(flags, 'mode');
  const rawMode = hasModeFlag ? (flags['mode'] === true ? '' : String(flags['mode']).trim()) : 'task';
  const resolvedMode = normalizeModeRequest(rawMode);
  if (resolvedMode !== 'task' && resolvedMode !== 'chat') {
    throw new Error(`渠道 B 流式测速仅支持 --mode task 或 --mode chat，收到非法 --mode ${rawMode || '(空)'}`);
  }
  const hasEffortFlag = Object.prototype.hasOwnProperty.call(flags, 'effort');
  const rawEffort = hasEffortFlag ? (flags['effort'] === true ? '' : String(flags['effort']).trim()) : '';
  const resolvedEffort = rawEffort ? normalizeEffortRequest(rawEffort) : null;
  if (resolvedMode === 'task' && hasEffortFlag) {
    throw new Error(`--mode task 不支持思考等级 --effort（收到：${rawEffort || '(空)'}）`);
  }
  if (hasEffortFlag && !resolvedEffort) {
    throw new Error(`非法的思考等级 --effort ${rawEffort || '(空)'}（仅支持 low / medium / high）`);
  }
  const parseOptionalPositiveNumberFlag = (flagName) => {
    if (!Object.prototype.hasOwnProperty.call(flags, flagName)) return undefined;
    const rawVal = flags[flagName];
    if (typeof rawVal === 'boolean' || String(rawVal).trim() === '') {
      throw new Error(`参数 --${flagName} 缺少有效正数取值`);
    }
    const parsed = Number(rawVal);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`参数 --${flagName} 必须为正数，收到：${String(rawVal)}`);
    }
    return parsed;
  };
  const parsedTargetTokens = parseOptionalPositiveNumberFlag('target-tokens');
  const parsedMaxDurationSec = parseOptionalPositiveNumberFlag('max-duration-sec');
  const hasTokFlag = Object.prototype.hasOwnProperty.call(flags, 'tokenizer-version');
  const rawTokVer = hasTokFlag ? (flags['tokenizer-version'] === true ? '' : String(flags['tokenizer-version']).trim()) : '';
  const resolvedTokVer = rawTokVer || SPEED_TOKENIZER_VERSIONS.TOK_EST_V1;
  if (hasTokFlag && !Object.values(SPEED_TOKENIZER_VERSIONS).includes(resolvedTokVer)) {
    throw new Error(`非法的估算器版本 --tokenizer-version ${rawTokVer || '(空)'}（仅支持 tok_est_v1 / tok_est_v2）`);
  }
  const enableDiagnosticsV2 = Boolean(flags['diagnostics-v2']);
  const hasPromptProfileFlag = Object.prototype.hasOwnProperty.call(flags, 'prompt-profile');
  const rawPromptProfile = hasPromptProfileFlag
    ? (flags['prompt-profile'] === true ? '' : String(flags['prompt-profile']).trim())
    : '';
  const resolvedPromptProfile = rawPromptProfile || SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE;
  const allowedCliPromptProfiles = new Set([
    ...Object.values(SPEED_PROMPT_PROFILES),
    ...LEGACY_SPEED_PROMPT_PROFILES,
  ]);
  if (hasPromptProfileFlag && rawPromptProfile && !allowedCliPromptProfiles.has(resolvedPromptProfile)) {
    throw new Error(`非法的提示词配置档位 --prompt-profile ${rawPromptProfile}（仅支持 ${Object.values(SPEED_PROMPT_PROFILES).join(' / ')}）`);
  }
  if (
    resolveSpeedPromptVersion(resolvedPromptProfile) === SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V3 &&
    (!enableDiagnosticsV2 || resolvedTokVer !== SPEED_TOKENIZER_VERSIONS.TOK_EST_V2)
  ) {
    throw new Error(`--prompt-profile ${resolvedPromptProfile} 必须同时传 --diagnostics-v2 与 --tokenizer-version tok_est_v2`);
  }
  const allowLaunch = flags['no-launch'] ? false : true;
  const qs = new URLSearchParams();
  qs.set('model', resolvedModel.model);
  qs.set('mode', resolvedMode);
  if (resolvedEffort) qs.set('effort', resolvedEffort);
  if (parsedTargetTokens !== undefined) qs.set('targetTokens', String(parsedTargetTokens));
  if (parsedMaxDurationSec !== undefined) qs.set('maxDurationSec', String(parsedMaxDurationSec));
  if (rawPromptProfile) qs.set('promptProfile', resolvedPromptProfile);
  if (hasTokFlag) qs.set('tokenizerVersion', resolvedTokVer);
  if (enableDiagnosticsV2) qs.set('diagnosticsV2', 'true');
  qs.set('allowLaunch', allowLaunch ? 'true' : 'false');
  if (flags['report']) qs.set('reportToGateway', 'true');

  const healthUrl = `http://${config.localBridgeHost}:${config.localBridgePort}/health`;
  let bridgeAlive = false;
  try {
    const hc = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) });
    bridgeAlive = hc.ok;
  } catch {
    bridgeAlive = false;
  }

  if (bridgeAlive) {
    // 改用 node:http 按 (maxDurationSec + 90)s 动态设超时，绕过 Node v24 Undici 默认 300s headersTimeout 截断 360s 长测速
    const clampedDurSec = Math.max(
      SPEED_SAMPLE_DEFAULTS.MIN_MAX_DURATION_SEC,
      Math.min(SPEED_SAMPLE_DEFAULTS.MAX_MAX_DURATION_SEC, Math.round(parsedMaxDurationSec ?? SPEED_SAMPLE_DEFAULTS.DEFAULT_MAX_DURATION_SEC)),
    );
    const reqTimeoutMs = (clampedDurSec + 90) * 1000;
    const reqPath = `/slots/${encodeURIComponent(targetSlotId)}/probe-speed?${qs.toString()}`;
    const bridgeResp = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: config.localBridgeHost,
          port: config.localBridgePort,
          path: reqPath,
          method: 'POST',
          headers: { Connection: 'close' },
          timeout: reqTimeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            resolve({
              status: Number(res.statusCode || 0),
              text: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error(`本地桥测速请求超时（>${Math.round(reqTimeoutMs / 1000)}s）`));
      });
      req.on('error', reject);
      req.end();
    });
    if (bridgeResp.status < 200 || bridgeResp.status >= 300) {
      console.error(`触发本地桥测速采样失败：HTTP ${bridgeResp.status} ${bridgeResp.text}`);
      process.exitCode = 1;
      return;
    }
    console.log(bridgeResp.text);
    return;
  }

  if (flags['report']) {
    console.error('常驻本地桥未运行：离线 CLI 独立测速模式不支持 --report 上报网关，请先启动常驻执行器。');
    process.exitCode = 1;
    return;
  }

  // 离线独立测速同样严守 4608 MiB 内存硬门禁
  const memGuard = new MemoryGuard({ minAvailRamMb: config.minAvailRamMb });
  const memEval = memGuard.evaluateAdmission();
  if (!Number.isFinite(memEval.availRamMb) || memEval.availRamMb < SPEED_SAMPLE_DEFAULTS.MIN_AVAIL_RAM_MB) {
    const skipReport = buildNonCompletedSampleReport({
      sessionGen: 0,
      probeId: `cli_spd_${Date.now()}`,
      slotId: targetSlotId,
      requestedModel: resolvedModel.model,
      requestedEffort: resolvedEffort,
      mode: resolvedMode,
      promptProfile: resolvedPromptProfile,
      outcome: SAMPLE_OUTCOMES.SKIPPED,
      skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.RAM_BELOW_THRESHOLD,
      tokenizerVersion: resolvedTokVer,
      diagnosticsV2: enableDiagnosticsV2,
    });
    console.log(JSON.stringify({ ok: true, via: 'cli_standalone', probed: false, skipped: SAMPLE_SKIP_OR_ERROR_REASONS.RAM_BELOW_THRESHOLD, report: skipReport }, null, 2));
    return;
  }

  const eventLogger = new EventLogger({ filePath: config.paths.eventLogPath });
  const jobLauncher = new JobLauncher({ coreExePath: config.coreExePath, eventLogger });
  const chromePool = new ChromePool({ config, jobLauncher, eventLogger });
  const driver = new GeminiDriver({ config, chromePool, eventLogger });
  const sampler = new GeminiSpeedSampler({ config, chromePool, driver, eventLogger });

  try {
    const res = await sampler.runSpeedSample({
      sessionGen: 0,
      probeId: `cli_spd_${Date.now()}`,
      slotId: targetSlotId,
      requestedModel: resolvedModel.model,
      requestedEffort: resolvedEffort,
      mode: resolvedMode,
      promptProfile: resolvedPromptProfile,
      targetTokens: parsedTargetTokens,
      maxDurationSec: parsedMaxDurationSec,
      tokenizerVersion: resolvedTokVer,
      diagnosticsV2: enableDiagnosticsV2,
      allowLaunch,
      closeAfterIfLaunched: true,
    });
    console.log(JSON.stringify({ ok: true, via: 'cli_standalone', ...res }, null, 2));
  } finally {
    await chromePool.shutdownAll().catch(() => {});
    await jobLauncher.killAll().catch(() => {});
  }
}

async function cmdLoginSlot(config, slotId) {
  if (!slotId) {
    throw new Error('请指定槽位标识，例如：node ./src/cli.mjs login-slot gemini-1');
  }
  const eventLogger = new EventLogger({ filePath: config.paths.eventLogPath });
  const jobLauncher = new JobLauncher({ coreExePath: config.coreExePath, eventLogger });
  const chromePool = new ChromePool({ config, jobLauncher, eventLogger });
  // 短命 CLI 必须以 detached 独立拉起，防止 CLI 退出时经 Job Object 误杀登录窗口
  const info = await chromePool.openForManualLogin(slotId, { detached: true });
  console.log(JSON.stringify({
    ok: true,
    message: '已独立拉起该槽位系统 Chrome，请完成一次性人工登录；登录态将永久保留在本机仓外独立目录中。',
    slot_id: info.slotId,
    cdp_port: info.cdpPort,
    reused: info.reused,
  }, null, 2));
}

/**
 * 为常驻执行器挂载未捕获 Promise 拒绝审计兜底，防止偶发异步拒绝在 Node v24 下导致守护进程直接退出。
 */
export function installDaemonProcessGuards({ eventLogger, targetProcess = process } = {}) {
  const onUnhandledRejection = (reason) => {
    const errName = reason instanceof Error ? (reason.name || 'Error') : typeof reason;
    const errMessage = reason instanceof Error ? (reason.message || 'unknown') : String(reason ?? 'unknown');
    eventLogger?.emit('runner_unhandled_rejection', {
      error_name: errName,
      error: errMessage,
    }, 'error');
  };
  targetProcess.on('unhandledRejection', onUnhandledRejection);
  return () => {
    targetProcess.off('unhandledRejection', onUnhandledRejection);
  };
}

async function cmdRun(config) {
  if (config.logicalIngressUrls.length === 0) {
    throw new Error('启动常驻执行器前必须配置至少一个 logical_ingress_urls 逻辑入口');
  }
  if (!config.runnerToken) {
    throw new Error('启动常驻执行器前必须配置已配对执行器认证令牌 SUPERSWARM_RUNNER_TOKEN（或 config.toml 中的 runner_token）');
  }

  const eventLogger = new EventLogger({ filePath: config.paths.eventLogPath });
  const removeProcessGuards = installDaemonProcessGuards({ eventLogger });
  const ledger = new RunnerLedger({ ledgerPath: config.paths.ledgerPath });
  const memoryGuard = new MemoryGuard({ minAvailRamMb: config.minAvailRamMb });
  const jobLauncher = new JobLauncher({ coreExePath: config.coreExePath, eventLogger });
  const coreWarning = jobLauncher.getConfigWarning();
  if (coreWarning) {
    eventLogger.emit('runner_startup_warning', { warning: coreWarning }, 'warn');
  }

  const chromePool = new ChromePool({ config, jobLauncher, eventLogger });
  const driver = new GeminiDriver({ config, chromePool, eventLogger });
  const gateway = new GatewayClient({ config });

  let bridge = null;
  const engine = new RunnerEngine({
    config,
    gateway,
    ledger,
    memoryGuard,
    jobLauncher,
    chromePool,
    driver,
    eventLogger,
    hooks: {
      onDrainComplete: async () => {
        removeProcessGuards();
        if (bridge) {
          await bridge.stop().catch(() => {});
        }
        process.exitCode = 0;
      },
    },
  });

  bridge = new LocalBridgeServer({
    host: config.localBridgeHost,
    port: config.localBridgePort,
    allowCustomPorts: config.allowCustomPorts,
    getStatus: () => engine.getLocalStatusSnapshot(),
    getSlots: () => chromePool.getDetailedLocalStatus(),
    onLoginSlot: (slotId) => chromePool.openForManualLogin(slotId),
    onResumeSlot: (slotId) => chromePool.resumeSlot(slotId),
    onTriggerDrain: () => engine.triggerDrain('local_bridge_request'),
    onProbeUsage: (slotId, opts) => engine.probeUsageOnDemand(slotId, opts),
    onProbeSpeed: (slotId, opts) => engine.probeSpeedOnDemand(slotId, opts),
    eventLogger,
  });

  const listening = await bridge.start();

  const shutdown = async (signalName) => {
    removeProcessGuards();
    eventLogger.emit('runner_shutdown_signal', { signal: signalName });
    await engine.stop().catch(() => {});
    await bridge.stop().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  await engine.start();
  console.log(JSON.stringify({
    ok: true,
    runner_id: config.runnerId,
    machine_role: config.machineRole,
    local_bridge: `http://${listening.host}:${listening.port}`,
    job_object_mode: jobLauncher.getMode(),
  }));
}

async function main() {
  const { command, flags, positional } = parseCliArgs(process.argv);
  const config = buildConfigFromFlags(flags);

  if (command === 'probe-memory') {
    await cmdProbeMemory(config);
  } else if (command === 'self-check') {
    await cmdSelfCheck(config);
  } else if (command === 'status') {
    await cmdStatus(config);
  } else if (command === 'probe-usage') {
    await cmdProbeUsage(config, positional[0], flags);
  } else if (command === 'probe-speed') {
    await cmdProbeSpeed(config, positional[0], flags);
  } else if (command === 'login-slot') {
    await cmdLoginSlot(config, positional[0]);
  } else if (command === 'run') {
    await cmdRun(config);
  } else {
    console.error(`未知子命令：${command}（支持：run | login-slot <slot_id> | probe-usage [slot_id] | probe-speed <slot_id> | status | probe-memory | self-check）`);
    process.exitCode = 1;
  }
}

const isDirectRun = Boolean(
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase(),
);

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[superswarm-runner] ${err?.message || err}`);
    process.exit(1);
  });
}
