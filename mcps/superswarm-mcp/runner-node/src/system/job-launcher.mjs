/**
 * SuperSwarm MCP Runner 子进程树托管启动器。
 * 优先复用 superswarm-core run-in-job（Windows Job Object 零孤儿强杀），
 * 未部署核心二进制时回退为跨平台受控进程树强杀（Windows taskkill /T /F，POSIX 进程组信号）。
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const LAUNCH_MODES = Object.freeze({
  CORE_JOB: 'superswarm_core_run_in_job',
  DIRECT_FALLBACK: 'direct_tree_fallback',
});

function isLocalRegularFile(filePath) {
  if (!filePath || typeof filePath !== 'string' || !filePath.trim()) {
    return false;
  }
  try {
    return fs.statSync(filePath.trim()).isFile();
  } catch {
    return false;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM 表示目标进程存在但当前权限受限
    return Boolean(err && err.code === 'EPERM');
  }
}

function safeEmitEvent(eventLogger, eventType, details, severity = 'info') {
  if (!eventLogger || typeof eventLogger.emit !== 'function') {
    return;
  }
  try {
    eventLogger.emit(eventType, details, severity);
  } catch {
    // 日志异常不得阻塞进程托管与清理主链路
  }
}

/**
 * 托管子进程树启动与生命周期回收管理器。
 */
export class JobLauncher {
  constructor({ coreExePath = null, eventLogger = null } = {}) {
    this.coreExePath = typeof coreExePath === 'string' && coreExePath.trim()
      ? coreExePath.trim()
      : null;
    this.eventLogger = eventLogger || null;
    this._activeHandles = new Set();
  }

  /**
   * 判定当前生效的进程树托管模式。
   */
  getMode() {
    if (isLocalRegularFile(this.coreExePath)) {
      return LAUNCH_MODES.CORE_JOB;
    }
    return LAUNCH_MODES.DIRECT_FALLBACK;
  }

  /**
   * 当显式配置了 coreExePath 但本机文件不存在时返回明确告警，防止静默误以为受 Job Object 保护。
   */
  getConfigWarning() {
    if (this.coreExePath && !isLocalRegularFile(this.coreExePath)) {
      return `已配置 coreExePath 但文件不存在，当前回退为 direct_tree_fallback 模式`;
    }
    return null;
  }

  /**
   * 拉起受托管子进程，纳入活跃集合并在退出时自动回收。
   * 默认采用 stdio: 'ignore'，避免长跑 Chrome 写满 Windows 匿名管道缓冲区导致永久死锁。
   */
  spawnManaged(command, args = [], options = {}) {
    if (!command || typeof command !== 'string' || !command.trim()) {
      throw new Error('spawnManaged 失败：必须提供有效的 command');
    }
    const argList = Array.isArray(args) ? args.map((item) => String(item)) : [];
    const mode = this.getMode();
    const warning = this.getConfigWarning();
    if (warning) {
      safeEmitEvent(this.eventLogger, 'job_launcher_fallback_warning', { mode, warning }, 'warn');
    }
    const isWin = process.platform === 'win32';

    const spawnOpts = {
      ...options,
      stdio: options.stdio ?? 'ignore',
      windowsHide: options.windowsHide ?? true,
      shell: options.shell ?? false,
    };

    // 非 Windows 回退模式默认建立独立进程组，便于对整棵进程树发送信号
    if (!isWin && mode === LAUNCH_MODES.DIRECT_FALLBACK && options.detached === undefined) {
      spawnOpts.detached = true;
    }

    const useProcessGroup = !isWin && Boolean(spawnOpts.detached);
    const child = mode === LAUNCH_MODES.CORE_JOB
      ? spawn(this.coreExePath, ['run-in-job', '--', command, ...argList], spawnOpts)
      : spawn(command, argList, spawnOpts);

    let exited = false;
    let exitCode = null;
    let signalCode = null;
    let spawnError = null;
    let resolveExit;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });

    const finalizeExit = (code, signal, err = null) => {
      if (exited) return;
      exited = true;
      exitCode = code ?? null;
      signalCode = signal ?? null;
      spawnError = err;
      this._activeHandles.delete(handle);
      safeEmitEvent(
        this.eventLogger,
        'job_process_exited',
        {
          pid: child.pid ?? null,
          mode,
          command,
          exit_code: exitCode,
          signal: signalCode,
          error: err ? err.message : null,
        },
        err ? 'warn' : 'info',
      );
      resolveExit({
        exited: true,
        code: exitCode,
        signal: signalCode,
        ...(err ? { error: err.message } : {}),
      });
    };

    child.once('exit', (code, signal) => {
      finalizeExit(code, signal, null);
    });
    child.once('error', (err) => {
      finalizeExit(null, null, err);
    });

    const isAlive = () => {
      if (exited || child.exitCode !== null || child.signalCode !== null) {
        return false;
      }
      if (!child.pid) {
        return false;
      }
      return isPidAlive(child.pid);
    };

    const waitForExit = async (timeoutMs = 5000) => {
      if (exited) {
        return {
          exited: true,
          code: exitCode,
          signal: signalCode,
          ...(spawnError ? { error: spawnError.message } : {}),
        };
      }

      const parsedTimeout = Number(timeoutMs);
      const effectiveTimeout = Number.isFinite(parsedTimeout) && parsedTimeout >= 0
        ? Math.floor(parsedTimeout)
        : 5000;

      if (effectiveTimeout === 0) {
        return {
          exited: false,
          code: null,
          signal: null,
        };
      }

      let timerId = null;
      try {
        return await Promise.race([
          exitPromise,
          new Promise((resolve) => {
            timerId = setTimeout(() => {
              resolve({
                exited: false,
                code: null,
                signal: null,
              });
            }, effectiveTimeout);
            if (typeof timerId.unref === 'function') {
              timerId.unref();
            }
          }),
        ]);
      } finally {
        if (timerId !== null) {
          clearTimeout(timerId);
        }
      }
    };

    let activeKillPromise = null;
    const killTree = async (timeoutMs = 5000) => {
      if (!isAlive()) {
        this._activeHandles.delete(handle);
        return {
          killed: true,
          alreadyExited: true,
          code: exitCode,
          signal: signalCode,
        };
      }
      if (activeKillPromise) {
        return activeKillPromise;
      }

      const parsedTimeout = Number(timeoutMs);
      const totalBudget = Number.isFinite(parsedTimeout) && parsedTimeout > 0
        ? Math.floor(parsedTimeout)
        : 5000;

      activeKillPromise = (async () => {
        const pid = child.pid;
        if (isWin) {
          if (pid) {
            try {
              await execFileAsync(
                'taskkill.exe',
                ['/PID', String(pid), '/T', '/F'],
                {
                  windowsHide: true,
                  timeout: Math.min(totalBudget, 5000),
                },
              );
            } catch {
              // 进程在 taskkill 抵达前可能已自行退出，容忍并继续核验退出态
            }
          }

          const firstWait = await waitForExit(Math.min(totalBudget, 2000));
          if (!firstWait.exited && isAlive()) {
            try {
              child.kill('SIGKILL');
            } catch {
              // 忽略已退出句柄异常
            }
            await waitForExit(Math.max(300, totalBudget - 2000));
          }
        } else {
          const softWaitMs = Math.min(Math.floor(totalBudget / 2), 2000);
          if (pid && useProcessGroup) {
            try {
              process.kill(-pid, 'SIGTERM');
            } catch {
              // 进程组已不存在时继续尝试单进程信号
            }
          }
          try {
            child.kill('SIGTERM');
          } catch {
            // 忽略已退出异常
          }

          const softResult = await waitForExit(softWaitMs);
          if (!softResult.exited && isAlive()) {
            if (pid && useProcessGroup) {
              try {
                process.kill(-pid, 'SIGKILL');
              } catch {
                // 忽略已退出异常
              }
            }
            try {
              child.kill('SIGKILL');
            } catch {
              // 忽略已退出异常
            }
            await waitForExit(Math.max(300, totalBudget - softWaitMs));
          }
        }

        const aliveAfter = isAlive();
        if (!aliveAfter) {
          this._activeHandles.delete(handle);
        }
        return {
          killed: !aliveAfter,
          alreadyExited: false,
          code: exitCode,
          signal: signalCode,
        };
      })();

      try {
        return await activeKillPromise;
      } finally {
        activeKillPromise = null;
      }
    };

    const handle = {
      get pid() {
        return child.pid ?? null;
      },
      getSpawnError: () => spawnError,
      mode,
      command,
      args: [...argList],
      child,
      isAlive,
      killTree,
      waitForExit,
    };

    this._activeHandles.add(handle);
    safeEmitEvent(this.eventLogger, 'job_process_spawned', {
      pid: child.pid ?? null,
      mode,
      command,
      arg_count: argList.length,
    });

    return handle;
  }

  /**
   * 返回当前仍处于活跃状态的托管进程数量（同时清理已退出残留项）。
   */
  listActiveCount() {
    for (const handle of Array.from(this._activeHandles)) {
      if (!handle.isAlive()) {
        this._activeHandles.delete(handle);
      }
    }
    return this._activeHandles.size;
  }

  /**
   * 并发安全强杀全部托管进程树。
   */
  async killAll(timeoutMs = 5000) {
    const handles = Array.from(this._activeHandles);
    await Promise.allSettled(handles.map((handle) => handle.killTree(timeoutMs)));
    return {
      attempted: handles.length,
      remaining: this.listActiveCount(),
    };
  }
}
