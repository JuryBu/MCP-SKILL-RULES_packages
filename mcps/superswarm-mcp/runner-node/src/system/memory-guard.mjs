/**
 * SuperSwarm MCP Runner 物理内存采样与新单准入熔断守卫。
 * 支持 libuv 跨平台快速采样与 Windows 原生 kernel32.dll!GlobalMemoryStatusEx 实证探测。
 */

import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import { DEFAULTS } from '../constants.mjs';

const execFileAsync = promisify(execFile);
const BYTES_PER_MIB = 1024 * 1024;
const ELEVATED_BUFFER_MB = 1024;

const WIN32_MEMORY_PROBE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.ComponentModel;',
  'using System.Runtime.InteropServices;',
  'public static class SuperSwarmWin32MemProbe {',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]',
  '  public struct MEMORYSTATUSEX {',
  '    public uint dwLength;',
  '    public uint dwMemoryLoad;',
  '    public ulong ullTotalPhys;',
  '    public ulong ullAvailPhys;',
  '    public ulong ullTotalPageFile;',
  '    public ulong ullAvailPageFile;',
  '    public ulong ullTotalVirtual;',
  '    public ulong ullAvailVirtual;',
  '    public ulong ullAvailExtendedVirtual;',
  '  }',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]',
  '  [return: MarshalAs(UnmanagedType.Bool)]',
  '  public static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX lpBuffer);',
  '  public static MEMORYSTATUSEX Query() {',
  '    MEMORYSTATUSEX state = new MEMORYSTATUSEX();',
  '    state.dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX));',
  '    if (!GlobalMemoryStatusEx(ref state)) {',
  '      throw new Win32Exception(Marshal.GetLastWin32Error());',
  '    }',
  '    return state;',
  '  }',
  '}',
  "'@ -Language CSharp",
  '$s = [SuperSwarmWin32MemProbe]::Query()',
  '[PSCustomObject]@{',
  '  totalPhys = $s.ullTotalPhys',
  '  availPhys = $s.ullAvailPhys',
  '  memLoadPct = $s.dwMemoryLoad',
  '  availPageFile = $s.ullAvailPageFile',
  '} | ConvertTo-Json -Compress',
].join('\n');

function bytesToIntMb(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n / BYTES_PER_MIB);
}

function clampPct(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, Math.round(n)));
}

/**
 * 基于 Node os.totalmem/os.freemem（Windows 下由 libuv 直调 GlobalMemoryStatusEx）采样系统物理内存。
 */
export function sampleSystemMemory() {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const totalRamMb = bytesToIntMb(totalBytes);
  const availRamMb = bytesToIntMb(freeBytes);
  const memLoadPct = totalBytes > 0
    ? clampPct(((totalBytes - freeBytes) / totalBytes) * 100)
    : 0;

  return {
    totalRamMb,
    availRamMb,
    memLoadPct,
    source: 'libuv_global_memory_status_ex',
    sampledAt: new Date().toISOString(),
  };
}

/**
 * 在 Windows 上通过 PowerShell 直接 P/Invoke kernel32.dll!GlobalMemoryStatusEx 探测物理内存；
 * 非 Windows 平台自动回退至 sampleSystemMemory()。
 */
export async function probeWin32GlobalMemoryStatusEx({ timeoutMs = 8000 } = {}) {
  if (process.platform !== 'win32') {
    return sampleSystemMemory();
  }

  const parsedTimeout = Number(timeoutMs);
  const effectiveTimeout = Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? Math.floor(parsedTimeout)
    : 8000;

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', WIN32_MEMORY_PROBE_SCRIPT],
    {
      timeout: effectiveTimeout,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
    },
  );

  const trimmed = String(stdout || '').trim();
  if (!trimmed) {
    throw new Error('GlobalMemoryStatusEx 探测返回空输出');
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`GlobalMemoryStatusEx 输出解析失败：${err.message}`);
  }

  return {
    totalRamMb: bytesToIntMb(parsed.totalPhys),
    availRamMb: bytesToIntMb(parsed.availPhys),
    memLoadPct: clampPct(parsed.memLoadPct),
    availPageFileMb: bytesToIntMb(parsed.availPageFile),
    source: 'win32_global_memory_status_ex',
    sampledAt: new Date().toISOString(),
  };
}

/**
 * 内存水位准入熔断器：可用物理内存低于红线时拒接新单，不影响在途任务。
 */
export class MemoryGuard {
  constructor({
    minAvailRamMb = DEFAULTS.MIN_AVAIL_RAM_MB,
    sampler = sampleSystemMemory,
  } = {}) {
    if (typeof sampler !== 'function') {
      throw new Error('MemoryGuard 初始化失败：sampler 必须为函数');
    }
    this._sampler = sampler;
    this._minAvailRamMb = DEFAULTS.MIN_AVAIL_RAM_MB;
    this.setMinAvailRamMb(minAvailRamMb);
  }

  setMinAvailRamMb(mb) {
    const val = Number(mb);
    if (!Number.isFinite(val) || val < 0) {
      throw new Error(`minAvailRamMb 必须为非负有限数，收到：${mb}`);
    }
    this._minAvailRamMb = Math.floor(val);
    return this._minAvailRamMb;
  }

  getMinAvailRamMb() {
    return this._minAvailRamMb;
  }

  sample() {
    const snap = this._sampler();
    if (!snap || typeof snap !== 'object') {
      throw new Error('内存采样器返回了无效快照');
    }
    return {
      totalRamMb: Math.max(0, Math.floor(Number(snap.totalRamMb ?? 0))),
      availRamMb: Math.max(0, Math.floor(Number(snap.availRamMb ?? 0))),
      memLoadPct: clampPct(snap.memLoadPct ?? 0),
      source: String(snap.source || 'custom_sampler'),
      sampledAt: typeof snap.sampledAt === 'string' ? snap.sampledAt : new Date().toISOString(),
    };
  }

  evaluateAdmission() {
    const snap = this.sample();
    const minAvailRamMb = this._minAvailRamMb;

    if (snap.availRamMb < minAvailRamMb) {
      return {
        admitNewDispatch: false,
        memoryPressure: 'critical',
        reason: 'avail_ram_below_threshold',
        availRamMb: snap.availRamMb,
        totalRamMb: snap.totalRamMb,
        memLoadPct: snap.memLoadPct,
        minAvailRamMb,
        source: snap.source,
        sampledAt: snap.sampledAt,
      };
    }

    if (snap.availRamMb < minAvailRamMb + ELEVATED_BUFFER_MB) {
      return {
        admitNewDispatch: true,
        memoryPressure: 'elevated',
        reason: null,
        availRamMb: snap.availRamMb,
        totalRamMb: snap.totalRamMb,
        memLoadPct: snap.memLoadPct,
        minAvailRamMb,
        source: snap.source,
        sampledAt: snap.sampledAt,
      };
    }

    return {
      admitNewDispatch: true,
      memoryPressure: 'normal',
      reason: null,
      availRamMb: snap.availRamMb,
      totalRamMb: snap.totalRamMb,
      memLoadPct: snap.memLoadPct,
      minAvailRamMb,
      source: snap.source,
      sampledAt: snap.sampledAt,
    };
  }
}
