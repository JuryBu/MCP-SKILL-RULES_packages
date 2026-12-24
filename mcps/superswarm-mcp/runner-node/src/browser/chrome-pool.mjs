/**
 * SuperSwarm MCP Runner 可控系统 Chrome 多槽位浏览器池管理模块。
 * 职责：
 * 1. 按槽位隔离 UserDataDir 与固定 CDP 端口（19230..19249），严禁混用其他浏览器工具目录或禁止端口；
 * 2. 始终以非无头模式启动可控系统 Chrome，便于人工补登与随时经 CDP 附着巡检；
 * 3. 统一维护槽位生命周期（就绪/忙碌/重验暂停/风控暂停/冷却）、闲置非保活浏览器回收与有序关停；
 * 4. 严格区分远程上报脱敏快照与本机回环管理状态，杜绝 profileDir 等本机私密信息外泄。
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULTS,
  PORT_RANGES,
  PROVIDERS,
  SLOT_STATES,
} from '../constants.mjs';

const FORBIDDEN_PROFILE_MARKER = 'web-fetcher-profiles';

const ALLOWED_PAUSE_STATES = new Set([
  SLOT_STATES.REAUTH_PAUSED,
  SLOT_STATES.CHALLENGE_PAUSED,
  SLOT_STATES.COOLDOWN,
]);

/**
 * 构造系统 Chrome 启动参数（纯函数，便于单测校验）。
 * 严禁加入 --headless，保证可控桌面窗口与人工补登友好。
 */
export function buildChromeLaunchArgs({
  profileDir,
  cdpPort,
  proxyUrl = null,
  startUrl = null,
  forManualLogin = false,
  allowCustomPorts = false,
} = {}) {
  const normalizedProfileDir = String(profileDir ?? '').trim();
  if (!normalizedProfileDir) {
    throw new Error('缺少有效的浏览器配置目录 profileDir');
  }
  if (normalizedProfileDir.toLowerCase().includes(FORBIDDEN_PROFILE_MARKER)) {
    throw new Error(`禁止复用隔离范围外的浏览器配置目录：${normalizedProfileDir}`);
  }

  const port = Number(cdpPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`CDP 端口号非法：${cdpPort}`);
  }
  if (PORT_RANGES.FORBIDDEN_PORTS.includes(port)) {
    throw new Error(`CDP 端口 ${port} 命中系统禁止避让端口表`);
  }
  if (!allowCustomPorts && (port < PORT_RANGES.CDP_MIN || port > PORT_RANGES.CDP_MAX)) {
    throw new Error(`CDP 端口 ${port} 超出契约允许区间 [${PORT_RANGES.CDP_MIN}, ${PORT_RANGES.CDP_MAX}]`);
  }

  const args = [
    `--user-data-dir=${normalizedProfileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    '--noerrdialogs',
    '--disable-background-networking',
    '--disable-popup-blocking',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
  ];

  const trimmedProxy = proxyUrl ? String(proxyUrl).trim() : '';
  if (trimmedProxy) {
    args.push(`--proxy-server=${trimmedProxy}`);
  }

  // 人工补登模式保留完整桌面交互窗口，不附加任何静默或无头标志
  void forManualLogin;

  const trimmedStartUrl = startUrl ? String(startUrl).trim() : '';
  args.push(trimmedStartUrl || 'about:blank');

  return args;
}

/**
 * 纯函数：检查 Chrome Default/Preferences 中的 browser.window_placement 是否离屏或近乎完全离屏
 * （例如历史窗口被拖到 x=-1250..30 仅剩 30px 露在屏内，易被前景窗口完全遮挡触发渲染降频）。
 * 若离屏则就地修正回 work_area 内部合理区域并返回变化明细；在屏内或最大化窗口保持原样不触碰。
 */
export function sanitizeOffscreenWindowPlacement(prefData) {
  const wp = prefData?.browser?.window_placement;
  if (!wp || typeof wp !== 'object') {
    return { changed: false, reason: 'missing_placement' };
  }
  if (wp.maximized === true) {
    return { changed: false, reason: 'maximized' };
  }
  const workLeft = Number(wp.work_area_left);
  const workTop = Number(wp.work_area_top);
  const workRight = Number(wp.work_area_right);
  const workBottom = Number(wp.work_area_bottom);
  const left = Number(wp.left);
  const top = Number(wp.top);
  const right = Number(wp.right);
  const bottom = Number(wp.bottom);
  if (
    ![workLeft, workTop, workRight, workBottom, left, top, right, bottom].every(Number.isFinite) ||
    workRight <= workLeft ||
    workBottom <= workTop
  ) {
    return { changed: false, reason: 'invalid_bounds' };
  }

  const origW = Math.max(1, right - left);
  const origH = Math.max(1, bottom - top);
  const visW = Math.max(0, Math.min(right, workRight) - Math.max(left, workLeft));
  const visH = Math.max(0, Math.min(bottom, workBottom) - Math.max(top, workTop));
  const visibleRatio = (visW * visH) / (origW * origH);

  if (visW >= 300 && visH >= 240 && visibleRatio >= 0.5) {
    return { changed: false, reason: 'on_screen' };
  }

  const workW = workRight - workLeft;
  const workH = workBottom - workTop;
  const marginX = workW > 160 ? 80 : 0;
  const marginY = workH > 120 ? 40 : 0;
  const maxW = Math.max(1, workW - marginX * 2);
  const maxH = Math.max(1, workH - marginY * 2);
  const targetW = Math.min(maxW, Math.max(Math.min(1024, maxW), origW));
  const targetH = Math.min(maxH, Math.max(Math.min(720, maxH), origH));
  const newLeft = Math.round(workLeft + marginX);
  const newTop = Math.round(workTop + marginY);
  const newRight = Math.round(newLeft + targetW);
  const newBottom = Math.round(newTop + targetH);

  const previousRect = { left, top, right, bottom };
  wp.left = newLeft;
  wp.top = newTop;
  wp.right = newRight;
  wp.bottom = newBottom;
  return {
    changed: true,
    reason: 'offscreen_repaired',
    previousRect,
    repairedRect: { left: newLeft, top: newTop, right: newRight, bottom: newBottom },
  };
}

/**
 * 启动 Chrome 进程前检查并原子修复离屏的 Default/Preferences 窗口坐标（仅在无运行实例时调用）。
 * 任何读/解析/写盘异常一律静默容错，绝不阻断浏览器启动或损伤原有登录态与配置。
 */
export function ensureProfileWindowOnScreen(profileDir) {
  const dir = String(profileDir || '').trim();
  if (!dir) {
    return { repaired: false, reason: 'missing_profile_dir' };
  }
  const prefPath = path.join(dir, 'Default', 'Preferences');
  if (!fs.existsSync(prefPath)) {
    return { repaired: false, reason: 'missing_file' };
  }
  try {
    if (fs.lstatSync(prefPath).isSymbolicLink()) {
      return { repaired: false, reason: 'symlink_skipped' };
    }
  } catch {
    return { repaired: false, reason: 'missing_file' };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
  } catch {
    return { repaired: false, reason: 'parse_error' };
  }
  const result = sanitizeOffscreenWindowPlacement(parsed);
  if (!result.changed) {
    return { repaired: false, reason: result.reason };
  }
  const tmpPath = `${prefPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(parsed), 'utf8');
    fs.renameSync(tmpPath, prefPath);
    return {
      repaired: true,
      reason: result.reason,
      previousRect: result.previousRect,
      repairedRect: result.repairedRect,
    };
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    return { repaired: false, reason: 'write_error' };
  }
}

const DIRTY_PROFILE_EXIT_TYPES = new Set(['crashed', 'sessionended']);

/**
 * 纯函数：检查 Chrome Default/Preferences 是否残留非正常退出崩溃标记（exit_type="Crashed"/"SessionEnded" 或 exited_cleanly=false），
 * 仅在命中脏崩溃标记时就地归一为正常退出态，配合命令行禁用气泡标志双保险消除高版本 Chrome 恢复弹窗挡屏。
 */
export function sanitizeCrashedProfileExitState(prefData) {
  const profile = prefData?.profile;
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    return { changed: false, reason: 'missing_profile' };
  }
  const prevExitType = profile.exit_type;
  const prevExitedCleanly = profile.exited_cleanly;
  const isDirtyExitType = typeof prevExitType === 'string' && DIRTY_PROFILE_EXIT_TYPES.has(prevExitType.trim().toLowerCase());
  const isDirtyCleanFlag = prevExitedCleanly === false;
  if (!isDirtyExitType && !isDirtyCleanFlag) {
    return { changed: false, reason: 'already_clean' };
  }
  if (isDirtyExitType) {
    profile.exit_type = 'Normal';
  }
  if (isDirtyCleanFlag) {
    profile.exited_cleanly = true;
  }
  return {
    changed: true,
    reason: 'crash_state_cleared',
    previousExitType: prevExitType ?? null,
    previousExitedCleanly: prevExitedCleanly ?? null,
  };
}

/**
 * 启动新 Chrome 进程前检查并原子清除 Default/Preferences 中的崩溃退出标记（仅在无运行实例时调用）。
 * 绝不触碰登录态、Cookie、符号链接或账号配置；任何读/解析/写盘异常静默容错。
 */
export function ensureProfileCleanExitState(profileDir) {
  const dir = String(profileDir || '').trim();
  if (!dir) {
    return { repaired: false, reason: 'missing_profile_dir' };
  }
  const prefPath = path.join(dir, 'Default', 'Preferences');
  if (!fs.existsSync(prefPath)) {
    return { repaired: false, reason: 'missing_file' };
  }
  try {
    if (fs.lstatSync(prefPath).isSymbolicLink()) {
      return { repaired: false, reason: 'symlink_skipped' };
    }
  } catch {
    return { repaired: false, reason: 'missing_file' };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
  } catch {
    return { repaired: false, reason: 'parse_error' };
  }
  const result = sanitizeCrashedProfileExitState(parsed);
  if (!result.changed) {
    return { repaired: false, reason: result.reason };
  }
  const tmpPath = `${prefPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(parsed), 'utf8');
    fs.renameSync(tmpPath, prefPath);
    return {
      repaired: true,
      reason: result.reason,
      previousExitType: result.previousExitType,
      previousExitedCleanly: result.previousExitedCleanly,
    };
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    return { repaired: false, reason: 'write_error' };
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });
}

export class ChromePool {
  constructor({ config, jobLauncher, eventLogger = null, fetchImpl = fetch } = {}) {
    if (!config || typeof config !== 'object') {
      throw new Error('初始化 ChromePool 必须提供有效配置对象 config');
    }
    this.config = config;
    this.jobLauncher = jobLauncher;
    this.eventLogger = eventLogger;
    this.fetchImpl = fetchImpl;
    this.slots = new Map();
    this._launching = new Map();
    this._closing = new Map();

    const configuredSlots = Array.isArray(config.slots) ? config.slots : [];
    for (const slot of configuredSlots) {
      this.slots.set(slot.slotId, {
        slotId: slot.slotId,
        provider: slot.provider || PROVIDERS.GEMINI_WEB,
        cdpPort: slot.cdpPort,
        profileDir: slot.profileDir,
        keepWarm: Boolean(slot.keepWarm),
        proxyUrl: slot.proxyUrl ?? config.proxyUrl ?? null,
        state: slot.initialState || SLOT_STATES.READY,
        activeTaskId: null,
        lastActiveAt: 0,
        startedAt: 0,
        handle: null,
        ownedProcess: false,
        browserRunning: false,
        pauseReason: null,
        pausedAt: null,
        cooldownUntil: null,
        manualLoginActive: false,
        readonlyRefCount: 0,
      });
    }
  }

  _emitEvent(eventName, payload) {
    if (!this.eventLogger) return;
    try {
      if (typeof this.eventLogger.emit === 'function') {
        this.eventLogger.emit(eventName, payload);
      }
    } catch {
      // 审计日志写入异常不得中断浏览器池主控流程
    }
  }

  _requireSlot(slotId) {
    const slot = this.slots.get(slotId);
    if (!slot) {
      const err = new Error(`未知槽位标识：${slotId}`);
      err.code = 'SLOT_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }
    return slot;
  }

  /**
   * 探测指定本机回环 CDP 端口是否已就绪并返回 /json/version JSON。
   */
  async probeCdpVersion(cdpPort, timeoutMs = 1200) {
    const port = Number(cdpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }

    const controller = new AbortController();
    const effectiveTimeout = Math.max(50, Number(timeoutMs) || 1200);
    const timer = setTimeout(() => {
      controller.abort();
    }, effectiveTimeout);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    try {
      const response = await this.fetchImpl(`http://127.0.0.1:${port}/json/version`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!response || !response.ok) {
        return null;
      }
      const data = await response.json();
      if (!data || typeof data !== 'object') {
        return null;
      }
      return data;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  _refreshCooldowns(nowMs = Date.now()) {
    for (const slot of this.slots.values()) {
      if (
        slot.state === SLOT_STATES.COOLDOWN &&
        slot.cooldownUntil !== null &&
        Number.isFinite(slot.cooldownUntil) &&
        nowMs >= slot.cooldownUntil
      ) {
        slot.state = slot.activeTaskId ? SLOT_STATES.BUSY : SLOT_STATES.READY;
        slot.cooldownUntil = null;
        slot.pauseReason = null;
        slot.pausedAt = null;
        this._emitEvent('slot_cooldown_expired', { slot_id: slot.slotId, state: slot.state });
      }
    }
  }

  acquireReadonly(slotId) {
    const slot = this._requireSlot(slotId);
    slot.readonlyRefCount += 1;
    slot.lastActiveAt = Date.now();
  }

  releaseReadonly(slotId) {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    slot.readonlyRefCount = Math.max(0, slot.readonlyRefCount - 1);
    slot.lastActiveAt = Date.now();
  }

  /**
   * 轮询本机 CDP 端口直至获取到 webSocketDebuggerUrl；若托管进程提前退出或报错立即快速失败。
   */
  async waitForCdp(cdpPort, maxWaitMs = 20000, handle = null) {
    const budgetMs = Math.max(100, Number(maxWaitMs) || 20000);
    const deadline = Date.now() + budgetMs;

    while (Date.now() <= deadline) {
      if (handle && typeof handle.getSpawnError === 'function') {
        const spawnErr = handle.getSpawnError();
        if (spawnErr) {
          throw new Error(`系统 Chrome 启动失败：${spawnErr.message}`);
        }
      }
      if (handle && typeof handle.isAlive === 'function' && !handle.isAlive()) {
        // 进程可能因快速拉起单实例转交已有进程而退出，最后探测一次 CDP 再判定失败
        const probeOnce = await this.probeCdpVersion(cdpPort, 600);
        if (probeOnce && typeof probeOnce.webSocketDebuggerUrl === 'string' && probeOnce.webSocketDebuggerUrl.trim()) {
          return probeOnce.webSocketDebuggerUrl.trim();
        }
        throw new Error(`系统 Chrome 进程在 CDP 端口 ${cdpPort} 就绪前提前退出`);
      }
      const remaining = Math.max(100, deadline - Date.now());
      const version = await this.probeCdpVersion(cdpPort, Math.min(1200, remaining));
      if (version && typeof version.webSocketDebuggerUrl === 'string' && version.webSocketDebuggerUrl.trim()) {
        return version.webSocketDebuggerUrl.trim();
      }
      const sleepMs = Math.min(200, Math.max(0, deadline - Date.now()));
      if (sleepMs <= 0) {
        break;
      }
      await delay(sleepMs);
    }

    throw new Error(`等待槽位 CDP 端口 ${cdpPort} 就绪超时（>${budgetMs}ms）`);
  }

  /**
   * 确保指定槽位的系统 Chrome 在线可用；若已有实例运行则直接复用，避免撞 Profile 锁。
   */
  async ensureSlotBrowser(slotId, { forManualLogin = false, startUrl = null, detached = false } = {}) {
    const slot = this._requireSlot(slotId);

    // 若该槽正在执行 killTree 关停/轮换，先等彻底退净再探活或拉起，杜绝复用垂死 CDP 或撞 Profile 锁
    if (this._closing.has(slotId)) {
      await this._closing.get(slotId).catch(() => {});
    }

    if (this._launching.has(slotId)) {
      return this._launching.get(slotId);
    }

    const launchPromise = this._ensureSlotBrowserInternal(slot, { forManualLogin, startUrl, detached });
    this._launching.set(slotId, launchPromise);
    try {
      return await launchPromise;
    } finally {
      if (this._launching.get(slotId) === launchPromise) {
        this._launching.delete(slotId);
      }
    }
  }

  async _openUrlInExistingCdp(cdpPort, url) {
    if (!url || url === 'about:blank') return;
    try {
      await this.fetchImpl(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(url)}`, {
        method: 'PUT',
      });
    } catch {
      // 忽略旧版 CDP 不支持 PUT /json/new 时的非致命异常
    }
  }

  async _ensureSlotBrowserInternal(slot, { forManualLogin = false, startUrl = null, detached = false } = {}) {
    fs.mkdirSync(slot.profileDir, { recursive: true });

    const existing = await this.probeCdpVersion(slot.cdpPort);
    if (existing && typeof existing.webSocketDebuggerUrl === 'string' && existing.webSocketDebuggerUrl.trim()) {
      slot.browserRunning = true;
      const now = Date.now();
      slot.lastActiveAt = now;
      if (!slot.startedAt) {
        slot.startedAt = now;
      }
      if (forManualLogin) {
        slot.manualLoginActive = true;
        if (startUrl) {
          await this._openUrlInExistingCdp(slot.cdpPort, startUrl);
        }
      }
      return {
        slotId: slot.slotId,
        cdpPort: slot.cdpPort,
        wsEndpoint: existing.webSocketDebuggerUrl.trim(),
        reused: true,
      };
    }

    if (!this.config.chromePath || !String(this.config.chromePath).trim()) {
      throw new Error('未配置可用的系统 Chrome 可执行文件路径 chromePath');
    }

    // 拉起新 Chrome 前自动检测并原子归位离屏窗口坐标，防止窗口 97% 落于屏外被前景遮挡触发 Chromium 后台降频
    const placementCheck = ensureProfileWindowOnScreen(slot.profileDir);
    if (placementCheck.repaired) {
      this._emitEvent('slot_window_placement_repaired', {
        slot_id: slot.slotId,
        previous_rect: placementCheck.previousRect,
        repaired_rect: placementCheck.repairedRect,
      });
    }
    // 启动前同步清除上次强退残留的崩溃退出标记，配合命令行禁气泡标志双保险消除「要恢复页面吗」弹窗挡屏
    const crashCheck = ensureProfileCleanExitState(slot.profileDir);
    if (crashCheck.repaired) {
      this._emitEvent('slot_crash_exit_state_cleared', {
        slot_id: slot.slotId,
        previous_exit_type: crashCheck.previousExitType,
        previous_exited_cleanly: crashCheck.previousExitedCleanly,
      });
    } else if (crashCheck.reason === 'write_error') {
      this._emitEvent('slot_crash_exit_state_clear_failed', {
        slot_id: slot.slotId,
        reason: crashCheck.reason,
      });
    }

    const args = buildChromeLaunchArgs({
      profileDir: slot.profileDir,
      cdpPort: slot.cdpPort,
      proxyUrl: slot.proxyUrl,
      startUrl,
      forManualLogin,
      allowCustomPorts: Boolean(this.config.allowCustomPorts),
    });

    // 短命 CLI 人工登录命令须独立 detached 启动，避免退出 CLI 时经 Job Object 误杀登录窗口
    if (detached) {
      let detachedSpawnError = null;
      const child = spawn(this.config.chromePath, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.once('error', (err) => {
        detachedSpawnError = err;
      });
      child.unref();
      slot.ownedProcess = false;
      slot.browserRunning = true;
      slot.manualLoginActive = Boolean(forManualLogin);
      const now = Date.now();
      slot.lastActiveAt = now;
      slot.startedAt = now;
      const wsEndpoint = await this.waitForCdp(slot.cdpPort, 20000, {
        getSpawnError: () => detachedSpawnError,
        isAlive: () => !detachedSpawnError,
      });
      this._emitEvent('browser_started', {
        slot_id: slot.slotId,
        cdp_port: slot.cdpPort,
        for_manual_login: Boolean(forManualLogin),
        detached: true,
      });
      return {
        slotId: slot.slotId,
        cdpPort: slot.cdpPort,
        wsEndpoint,
        reused: false,
      };
    }

    if (!this.jobLauncher || typeof this.jobLauncher.spawnManaged !== 'function') {
      throw new Error('缺少有效的 jobLauncher.spawnManaged，无法托管拉起系统 Chrome');
    }

    const handle = await this.jobLauncher.spawnManaged(this.config.chromePath, args, {
      windowsHide: false,
      stdio: 'ignore',
    });
    slot.handle = handle;
    slot.ownedProcess = true;
    slot.browserRunning = true;
    if (forManualLogin) {
      slot.manualLoginActive = true;
    }
    const launchedAt = Date.now();
    slot.lastActiveAt = launchedAt;
    slot.startedAt = launchedAt;

    if (handle?.child && typeof handle.child.once === 'function') {
      handle.child.once('exit', () => {
        if (slot.handle === handle) {
          slot.handle = null;
          slot.ownedProcess = false;
          slot.browserRunning = false;
          slot.manualLoginActive = false;
          slot.startedAt = 0;
        }
      });
    }

    try {
      const wsEndpoint = await this.waitForCdp(slot.cdpPort, 20000, handle);
      slot.lastActiveAt = Date.now();
      this._emitEvent('browser_started', {
        slot_id: slot.slotId,
        cdp_port: slot.cdpPort,
        for_manual_login: Boolean(forManualLogin),
      });
      return {
        slotId: slot.slotId,
        cdpPort: slot.cdpPort,
        wsEndpoint,
        reused: false,
      };
    } catch (err) {
      try {
        if (handle && typeof handle.killTree === 'function') {
          await handle.killTree();
        }
      } catch {
        // 清理拉起失败进程时的次生错误忽略，保留原始启动失败原因
      }
      if (slot.handle === handle) {
        slot.handle = null;
        slot.ownedProcess = false;
        slot.browserRunning = false;
        slot.manualLoginActive = false;
        slot.startedAt = 0;
      }
      throw err;
    }
  }

  /**
   * 面向人工补登拉起指定槽位 Chrome，并打开配置的 Gemini 基地址。
   */
  async openForManualLogin(slotId, { detached = false } = {}) {
    const startUrl = this.config.geminiBaseUrl || DEFAULTS.GEMINI_BASE_URL;
    const launched = await this.ensureSlotBrowser(slotId, {
      forManualLogin: true,
      startUrl,
      detached,
    });
    this._emitEvent('slot_manual_login_opened', {
      slot_id: launched.slotId,
      cdp_port: launched.cdpPort,
      reused: launched.reused,
    });
    return {
      slot_id: launched.slotId,
      slotId: launched.slotId,
      cdp_port: launched.cdpPort,
      cdpPort: launched.cdpPort,
      wsEndpoint: launched.wsEndpoint,
      reused: launched.reused,
    };
  }

  markSlotBusy(slotId, taskId, { allowRecover = false } = {}) {
    this._refreshCooldowns();
    const slot = this._requireSlot(slotId);
    if (!allowRecover) {
      if (slot.state !== SLOT_STATES.READY && !(slot.state === SLOT_STATES.BUSY && slot.activeTaskId === taskId)) {
        const err = new Error(`槽位 ${slotId} 当前处于 ${slot.state}，拒绝覆写为忙碌态`);
        err.code = 'SLOT_NOT_AVAILABLE';
        throw err;
      }
      if (slot.activeTaskId && slot.activeTaskId !== taskId) {
        const err = new Error(`槽位 ${slotId} 已被任务 ${slot.activeTaskId} 占用，拒绝任务 ${taskId} 并发抢占`);
        err.code = 'SLOT_BUSY';
        throw err;
      }
    }
    slot.state = SLOT_STATES.BUSY;
    slot.activeTaskId = taskId ?? null;
    slot.manualLoginActive = false;
    slot.lastActiveAt = Date.now();
    return slot;
  }

  markSlotIdle(slotId, taskId = null) {
    const slot = this._requireSlot(slotId);
    if (taskId !== null && taskId !== undefined && slot.activeTaskId && slot.activeTaskId !== taskId) {
      return slot;
    }
    slot.activeTaskId = null;
    slot.lastActiveAt = Date.now();
    if (slot.state === SLOT_STATES.BUSY) {
      slot.state = SLOT_STATES.READY;
    }
    return slot;
  }

  pauseSlot(slotId, pauseState, reason, options = {}) {
    if (!ALLOWED_PAUSE_STATES.has(pauseState)) {
      throw new Error(`非法的槽位暂停状态：${pauseState}`);
    }
    const slot = this._requireSlot(slotId);
    const now = Date.now();
    slot.state = pauseState;
    slot.pauseReason = reason ? String(reason) : pauseState;
    slot.pausedAt = now;
    slot.lastActiveAt = now;
    if (pauseState === SLOT_STATES.COOLDOWN) {
      if (options.cooldownUntil !== undefined && options.cooldownUntil !== null) {
        slot.cooldownUntil = Number(options.cooldownUntil);
      } else if (Number.isFinite(options.cooldownMs) && options.cooldownMs > 0) {
        slot.cooldownUntil = now + Number(options.cooldownMs);
      }
    } else {
      slot.cooldownUntil = null;
    }

    this._emitEvent('slot_paused', {
      slot_id: slot.slotId,
      pause_state: pauseState,
      reason: slot.pauseReason,
      paused_at: slot.pausedAt,
      cooldown_until: slot.cooldownUntil,
    });
    return {
      slot_id: slot.slotId,
      state: slot.state,
      pause_reason: slot.pauseReason,
      cooldown_until: slot.cooldownUntil,
    };
  }

  /**
   * 人工恢复暂停槽位；若仍挂有活跃任务则恢复为 BUSY 而非 READY，仅返回可安全 JSON 序列化的脱敏摘要。
   */
  resumeSlot(slotId) {
    const slot = this._requireSlot(slotId);
    slot.state = slot.activeTaskId ? SLOT_STATES.BUSY : SLOT_STATES.READY;
    slot.pauseReason = null;
    slot.pausedAt = null;
    slot.cooldownUntil = null;
    slot.manualLoginActive = false;
    slot.lastActiveAt = Date.now();
    this._emitEvent('slot_resumed', {
      slot_id: slot.slotId,
      state: slot.state,
    });
    return {
      slot_id: slot.slotId,
      cdp_port: slot.cdpPort,
      state: slot.state,
      active_task_id: slot.activeTaskId,
    };
  }

  getSlot(slotId) {
    this._refreshCooldowns();
    return this.slots.get(slotId) || null;
  }

  isSlotAvailable(slotId) {
    this._refreshCooldowns();
    const slot = this.slots.get(slotId);
    if (!slot) return false;
    return slot.state === SLOT_STATES.READY && !slot.activeTaskId && !slot.manualLoginActive;
  }

  /**
   * 仅探查指定槽位当前是否已有存活的 Chrome CDP 实例，严禁拉起休眠浏览器（供顺风车采样零唤醒守卫使用）。
   */
  async getExistingSlotCdp(slotId) {
    const slot = this._requireSlot(slotId);
    if (this._launching.has(slotId)) {
      return null;
    }
    const aliveOwned = Boolean(
      slot.ownedProcess && slot.handle && typeof slot.handle.isAlive === 'function' && slot.handle.isAlive(),
    );
    if (!aliveOwned && !slot.browserRunning) {
      return null;
    }
    const existing = await this.probeCdpVersion(slot.cdpPort, 1200);
    if (!existing || typeof existing.webSocketDebuggerUrl !== 'string' || !existing.webSocketDebuggerUrl.trim()) {
      if (slot.ownedProcess && !aliveOwned) {
        slot.browserRunning = false;
      }
      return null;
    }
    slot.browserRunning = true;
    return {
      slotId: slot.slotId,
      cdpPort: slot.cdpPort,
      wsEndpoint: existing.webSocketDebuggerUrl.trim(),
      reused: true,
    };
  }

  /**
   * 面向跨重连/跨换进程隔离核验的直连端口探活（绝不信任内存态 browserRunning=false，绝不拉起新 Chrome）：
   * - 返回 status='alive'：端口实际响应 /json/list 数组（同时携带 targets）；
   * - 返回 status='not_running'：明确收到 ECONNREFUSED 且无存活托管进程，确证目标槽 Chrome 已退出；
   * - 返回 status='busy_launching' / 'unknown'：启动中、超时、非 200 或进程存活但端口暂不可达（调用方必须保守保持隔离）。
   */
  async probeSlotCdpStatus(slotId, timeoutMs = 1500) {
    const slot = this.slots.get(slotId);
    if (!slot) {
      return { status: 'slot_missing', cdpPort: null, aliveOwned: false, targets: null };
    }
    const aliveOwned = Boolean(
      slot.ownedProcess && slot.handle && typeof slot.handle.isAlive === 'function' && slot.handle.isAlive(),
    );
    if (this._launching.has(slotId)) {
      return { status: 'busy_launching', cdpPort: slot.cdpPort, aliveOwned, targets: null };
    }
    const port = Number(slot.cdpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { status: 'unknown', cdpPort: null, aliveOwned, targets: null };
    }

    const controller = new AbortController();
    const effectiveTimeout = Math.max(100, Number(timeoutMs) || 1500);
    const timer = setTimeout(() => {
      controller.abort();
    }, effectiveTimeout);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    try {
      const response = await this.fetchImpl(`http://127.0.0.1:${port}/json/list`, {
        method: 'GET',
        headers: { Connection: 'close' },
        signal: controller.signal,
      });
      if (!response || !response.ok) {
        return { status: 'unknown', cdpPort: port, aliveOwned, targets: null };
      }
      const data = await response.json().catch(() => null);
      if (!Array.isArray(data)) {
        return { status: 'unknown', cdpPort: port, aliveOwned, targets: null };
      }
      slot.browserRunning = true;
      return { status: 'alive', cdpPort: port, aliveOwned, targets: data };
    } catch (err) {
      const hasConnRefused = (e, depth = 0) => {
        if (!e || depth > 4) return false;
        const code = String(e.code || '').toUpperCase();
        if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(String(e.message || ''))) return true;
        if (Array.isArray(e.errors) && e.errors.some((sub) => hasConnRefused(sub, depth + 1))) return true;
        return hasConnRefused(e.cause, depth + 1);
      };
      if (hasConnRefused(err) && !aliveOwned) {
        slot.browserRunning = false;
        return { status: 'not_running', cdpPort: port, aliveOwned: false, targets: null };
      }
      return { status: 'unknown', cdpPort: port, aliveOwned, targets: null };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 关闭指定槽位由本进程托管启动的 Chrome 实例（用于按需手动采样临时拉起后的零残留回收）。
   */
  async closeSlotBrowser(slotId) {
    const slot = this._requireSlot(slotId);
    if (!slot.ownedProcess || !slot.handle) {
      return false;
    }
    // 硬保护：正在执行业务任务、人工登录、持有只读/探针引用或启动中时绝不强杀整棵 Chrome 树
    if (
      slot.activeTaskId ||
      slot.manualLoginActive ||
      slot.readonlyRefCount > 0 ||
      this._launching.has(slot.slotId)
    ) {
      return false;
    }
    if (this._closing.has(slot.slotId)) {
      await this._closing.get(slot.slotId).catch(() => {});
      return false;
    }
    const handle = slot.handle;
    slot.handle = null;
    slot.ownedProcess = false;
    slot.browserRunning = false;
    slot.startedAt = 0;
    const closePromise = (async () => {
      try {
        if (typeof handle.killTree === 'function') {
          await handle.killTree();
        }
      } catch {
        // 忽略已退出进程异常
      }
    })();
    this._closing.set(slot.slotId, closePromise);
    try {
      await closePromise;
    } finally {
      if (this._closing.get(slot.slotId) === closePromise) {
        this._closing.delete(slot.slotId);
      }
    }
    return true;
  }

  /**
   * 回收闲置超时的非保活托管 Chrome，并对完全空闲无页无探针的保活 Chrome 执行定期（默认 18h）或高内存压力安全轮换，
   * 彻底防止常驻 Chrome 长期运行累积 Windows PagedPool / 句柄，且绝不误杀正在启动、人工补登、只读复查或受上层调度锁保护的窗口。
   * 支持可选 beforeReapSlot(slotId)、isSlotProtected(slotId) 与 availRamMb（用于高内存压力提前轮换）。
   */
  async reapIdleBrowsers(nowMs = Date.now(), { beforeReapSlot = null, isSlotProtected = null, availRamMb = null } = {}) {
    this._refreshCooldowns(nowMs);
    const idleSec = Number(this.config.idleBrowserCloseSec ?? DEFAULTS.IDLE_BROWSER_CLOSE_SEC);
    const thresholdMs = Math.max(0, (Number.isFinite(idleSec) ? idleSec : DEFAULTS.IDLE_BROWSER_CLOSE_SEC) * 1000);
    const rawRotateIntervalSec = this.config.keepWarmRotateIntervalSec ?? DEFAULTS.KEEP_WARM_ROTATE_INTERVAL_SEC;
    const keepWarmRotateIntervalMs = Number.isFinite(Number(rawRotateIntervalSec)) && Number(rawRotateIntervalSec) > 0
      ? Number(rawRotateIntervalSec) * 1000
      : 0;
    const rawMinIdleSec = Number(this.config.keepWarmRotateMinIdleSec ?? DEFAULTS.KEEP_WARM_ROTATE_MIN_IDLE_SEC);
    const keepWarmMinIdleMs = Math.max(
      0,
      (Number.isFinite(rawMinIdleSec) ? rawMinIdleSec : DEFAULTS.KEEP_WARM_ROTATE_MIN_IDLE_SEC) * 1000,
    );
    const rawLowRamMb = Number(this.config.keepWarmRotateLowRamMb ?? DEFAULTS.KEEP_WARM_ROTATE_LOW_RAM_MB);
    const keepWarmLowRamMb = Number.isFinite(rawLowRamMb) ? rawLowRamMb : DEFAULTS.KEEP_WARM_ROTATE_LOW_RAM_MB;
    const rawLowRamUptimeSec = Number(
      this.config.keepWarmRotateLowRamMinUptimeSec ?? DEFAULTS.KEEP_WARM_ROTATE_LOW_RAM_MIN_UPTIME_SEC,
    );
    const keepWarmLowRamMinUptimeMs = Math.max(
      0,
      (Number.isFinite(rawLowRamUptimeSec) ? rawLowRamUptimeSec : DEFAULTS.KEEP_WARM_ROTATE_LOW_RAM_MIN_UPTIME_SEC) * 1000,
    );
    const numericAvailRamMb = availRamMb !== null && availRamMb !== undefined && Number.isFinite(Number(availRamMb))
      ? Number(availRamMb)
      : null;

    const closedSlotIds = [];
    const checkProtected = (sid) => {
      try {
        return typeof isSlotProtected === 'function' ? Boolean(isSlotProtected(sid)) : false;
      } catch {
        return true;
      }
    };

    for (const slot of this.slots.values()) {
      if (
        !slot.ownedProcess ||
        !slot.handle ||
        slot.activeTaskId ||
        slot.manualLoginActive ||
        slot.readonlyRefCount > 0 ||
        this._launching.has(slot.slotId) ||
        this._closing.has(slot.slotId) ||
        checkProtected(slot.slotId)
      ) {
        continue;
      }
      const idleDuration = nowMs - slot.lastActiveAt;
      let rotateReason = null;
      let uptimeMs = 0;

      if (slot.keepWarm) {
        if (idleDuration < keepWarmMinIdleMs) {
          continue;
        }
        const effectiveStartedAt = slot.startedAt > 0 ? slot.startedAt : slot.lastActiveAt;
        uptimeMs = effectiveStartedAt > 0 ? Math.max(0, nowMs - effectiveStartedAt) : 0;
        if (keepWarmRotateIntervalMs > 0 && uptimeMs >= keepWarmRotateIntervalMs) {
          rotateReason = 'scheduled_uptime';
        } else if (
          numericAvailRamMb !== null &&
          keepWarmLowRamMb > 0 &&
          numericAvailRamMb < keepWarmLowRamMb &&
          uptimeMs >= keepWarmLowRamMinUptimeMs
        ) {
          rotateReason = 'low_ram';
        } else {
          continue;
        }
      } else if (idleDuration < thresholdMs) {
        continue;
      }

      const originalHandle = slot.handle;
      if (typeof beforeReapSlot === 'function') {
        await beforeReapSlot(slot.slotId).catch(() => {});
        // 若回调期间该槽接了新单、开始测速、被占，或进程已退出/重建为新实例，放弃本次回收/轮换
        if (
          !slot.ownedProcess ||
          !slot.handle ||
          slot.handle !== originalHandle ||
          slot.activeTaskId ||
          slot.manualLoginActive ||
          slot.readonlyRefCount > 0 ||
          this._launching.has(slot.slotId) ||
          this._closing.has(slot.slotId) ||
          checkProtected(slot.slotId)
        ) {
          continue;
        }
      }

      const handle = slot.handle;
      slot.handle = null;
      slot.ownedProcess = false;
      slot.browserRunning = false;
      slot.startedAt = 0;

      const closePromise = (async () => {
        try {
          if (typeof handle.killTree === 'function') {
            await handle.killTree();
          }
        } catch {
          // 进程可能已提前退出，继续完成其余槽位回收
        }
      })();
      this._closing.set(slot.slotId, closePromise);
      try {
        await closePromise;
      } finally {
        if (this._closing.get(slot.slotId) === closePromise) {
          this._closing.delete(slot.slotId);
        }
      }

      closedSlotIds.push(slot.slotId);
      if (slot.keepWarm) {
        this._emitEvent('keep_warm_browser_rotated', {
          slot_id: slot.slotId,
          cdp_port: slot.cdpPort,
          reason: rotateReason,
          uptime_ms: uptimeMs,
          idle_ms: idleDuration,
          avail_ram_mb: numericAvailRamMb,
        });
      } else {
        this._emitEvent('idle_browser_reaped', {
          slot_id: slot.slotId,
          cdp_port: slot.cdpPort,
          idle_ms: idleDuration,
        });
      }
    }

    return closedSlotIds;
  }

  /**
   * 严格脱敏的远程上报槽位快照：仅保留匿名 slot_id、provider、cdp_port 与 state。
   */
  getSlotSnapshots() {
    this._refreshCooldowns();
    const snapshots = [];
    for (const slot of this.slots.values()) {
      snapshots.push({
        slot_id: slot.slotId,
        provider: slot.provider,
        cdp_port: slot.cdpPort,
        state: slot.state,
      });
    }
    return snapshots;
  }

  /**
   * 供本机回环管理桥展示的详细运行态列表（仅限 127.0.0.1 本地访问，不含 profileDir/proxyUrl/handle）。
   */
  getDetailedLocalStatus() {
    this._refreshCooldowns();
    const items = [];
    for (const slot of this.slots.values()) {
      const aliveOwned = Boolean(slot.ownedProcess && slot.handle && typeof slot.handle.isAlive === 'function' && slot.handle.isAlive());
      if (slot.ownedProcess && !aliveOwned) {
        slot.browserRunning = false;
      }
      items.push({
        slot_id: slot.slotId,
        provider: slot.provider,
        cdp_port: slot.cdpPort,
        state: slot.state,
        keep_warm: slot.keepWarm,
        active_task_id: slot.activeTaskId,
        manual_login_active: slot.manualLoginActive,
        browser_running: Boolean(aliveOwned || (!slot.ownedProcess && slot.browserRunning)),
        pause_reason: slot.pauseReason,
        paused_at: slot.pausedAt,
        cooldown_until: slot.cooldownUntil,
        last_active_at: slot.lastActiveAt,
      });
    }
    return items;
  }

  /**
   * 有序关闭全部由本进程托管启动的 Chrome 实例。
   */
  async shutdownAll() {
    let closedCount = 0;
    for (const slot of this.slots.values()) {
      if (slot.ownedProcess && slot.handle) {
        const handle = slot.handle;
        slot.handle = null;
        slot.ownedProcess = false;
        slot.browserRunning = false;
        slot.startedAt = 0;
        try {
          if (typeof handle.killTree === 'function') {
            await handle.killTree();
          }
          closedCount += 1;
        } catch {
          // 单个进程关闭失败不阻塞其余托管进程回收
        }
      } else {
        slot.browserRunning = false;
        slot.startedAt = 0;
      }
    }
    this._emitEvent('browser_pool_shutdown', {
      closed_count: closedCount,
    });
    return closedCount;
  }
}
