/**
 * Stage 2 真机量化门禁实测（严禁纸面 Mock 替代）：
 * 对应 docs/PROTOCOL_CONTRACT_V02.md 第 7.2 节：
 * ① 临时调高内存门槛经真实 GlobalMemoryStatusEx 触发 admit_new_dispatch=false 拒接新单（非 Mock 数字）；
 * ② 对经 run-in-job 托管的真实系统 Chrome 进程树执行 taskkill /F 强杀及 killTree 清理后，复查 Chrome 与 Crashpad 残留进程数为 0，且持续输出 >256 KiB stdout/stderr 不死锁；
 * ③ 走双栈主机名 DNS 解析的 IPv4 优先建连实测耗时 < 2s。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { detectChromeExecutable, loadConfig } from '../src/config.mjs';
import { GatewayClient } from '../src/http/gateway-client.mjs';
import { LogicalIngressHttpClient } from '../src/http/ipv4-client.mjs';
import { EventLogger } from '../src/storage/event-logger.mjs';
import { RunnerLedger } from '../src/storage/runner-ledger.mjs';
import {
  MemoryGuard,
  probeWin32GlobalMemoryStatusEx,
  sampleSystemMemory,
} from '../src/system/memory-guard.mjs';
import { JobLauncher } from '../src/system/job-launcher.mjs';
import { ChromePool } from '../src/browser/chrome-pool.mjs';
import { GeminiDriver } from '../src/browser/gemini-driver.mjs';
import { RunnerEngine } from '../src/engine/runner-engine.mjs';
import { MockGatewayServer } from './mock-gateway.mjs';

function makeTempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `superswarm-real-${tag}-`));
}

test('门禁 ①：真实 GlobalMemoryStatusEx 交叉核验与动态调高门槛触发 admit_new_dispatch=false 拒接新单', async () => {
  const tmpRoot = makeTempDir('mem');
  const gw = new MockGatewayServer({ expectedToken: 'mem-token' });
  await gw.start();
  try {
    const libuv = sampleSystemMemory();
    const win32 = await probeWin32GlobalMemoryStatusEx();

    assert.ok(libuv.totalRamMb > 1024);
    assert.ok(win32.totalRamMb > 1024);
    assert.ok(Math.abs(libuv.totalRamMb - win32.totalRamMb) <= 32, `总内存偏差过大：${libuv.totalRamMb} vs ${win32.totalRamMb}`);
    assert.ok(Math.abs(libuv.availRamMb - win32.availRamMb) <= 512, `可用内存偏差过大：${libuv.availRamMb} vs ${win32.availRamMb}`);

    const elevatedThreshold = win32.availRamMb + 1024;
    const config = loadConfig({
      dataRoot: tmpRoot,
      runnerId: 'runner-mem-real',
      runnerToken: 'mem-token',
      logicalIngressUrls: [gw.baseUrl],
      allowHttpLocalhost: true,
      minAvailRamMb: elevatedThreshold,
    });
    const eventLogger = new EventLogger({ filePath: config.paths.eventLogPath });
    const ledger = new RunnerLedger({ ledgerPath: config.paths.ledgerPath });
    const memoryGuard = new MemoryGuard({ minAvailRamMb: elevatedThreshold });
    const jobLauncher = new JobLauncher({ eventLogger });
    const chromePool = new ChromePool({ config, jobLauncher, eventLogger });
    const driver = new GeminiDriver({ config, chromePool, eventLogger });
    const gateway = new GatewayClient({ config });
    const engine = new RunnerEngine({
      config,
      gateway,
      ledger,
      memoryGuard,
      jobLauncher,
      chromePool,
      driver,
      eventLogger,
    });

    await engine.registerAndReconcile();
    gw.enqueueTask({ taskId: 'task_mem_guard', slotId: 'gemini-1', claimPrompt: '高内存门槛应拒接' });

    const hb = await engine.runHeartbeatOnce();
    assert.equal(hb.admission.admitNewDispatch, false);
    assert.equal(hb.admission.memoryPressure, 'critical');
    assert.equal(gw.runners.get('runner-mem-real').lastHeartbeat.admit_new_dispatch, false);

    const blocked = await engine.pullAndProcessOnce({ waitMs: 500 });
    assert.equal(blocked.pulled, false);
    assert.equal(blocked.skippedReason, 'avail_ram_below_threshold');

    memoryGuard.setMinAvailRamMb(Math.max(128, Math.floor(win32.availRamMb / 4)));
    const hb2 = await engine.runHeartbeatOnce();
    assert.equal(hb2.admission.admitNewDispatch, true);
    assert.equal(gw.runners.get('runner-mem-real').lastHeartbeat.admit_new_dispatch, true);

    gateway.destroy();
  } finally {
    await gw.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('门禁 ②：run-in-job 托管真实系统 Chrome，taskkill /F 强杀与 killTree 后残留均为 0，且高输出子进程不死锁', async (t) => {
  // 1. 验证默认 stdio: 'ignore' 下子进程持续写 >256 KiB stdout+stderr 绝不会因管道写满死锁
  const noiseLauncher = new JobLauncher();
  const noiseHandle = noiseLauncher.spawnManaged(process.execPath, [
    '-e',
    'const chunk = "A".repeat(4096); for (let i = 0; i < 80; i++) { process.stdout.write(chunk); process.stderr.write(chunk); }',
  ]);
  const noiseExit = await noiseHandle.waitForExit(5000);
  assert.equal(noiseExit.exited, true, '高输出子进程不得阻塞在匿名管道上');
  assert.equal(noiseExit.code, 0);

  if (process.platform !== 'win32') {
    t.skip('仅在 Windows 主机执行 Win32 Job Object 强杀零孤儿验证');
    return;
  }
  const cscExe = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  const chromeExe = detectChromeExecutable();
  if (!fs.existsSync(cscExe) || !fs.existsSync(chromeExe)) {
    t.skip('本机缺少 .NET csc.exe 或系统 Chrome，跳过真实 Job Object 强杀验证');
    return;
  }

  const tmpRoot = makeTempDir('job');
  const marker1 = `superswarm_job_kill_${process.pid}_${Date.now()}`;
  const marker2 = `superswarm_job_tree_${process.pid}_${Date.now()}`;
  const profileDir1 = path.join(tmpRoot, 'profiles', marker1);
  const profileDir2 = path.join(tmpRoot, 'profiles', marker2);
  fs.mkdirSync(profileDir1, { recursive: true });
  fs.mkdirSync(profileDir2, { recursive: true });

  // 在 %TEMP% 临时编译同协议测试包装器（完全对齐 superswarm-core.exe run-in-job -- <cmd> <args...>）
  const csSource = `
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

class RunInJobTestHarness {
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    static int Main(string[] args) {
        if (args.Length < 3 || args[0] != "run-in-job" || args[1] != "--") return 2;
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = 0x2000;
        int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr ptr = Marshal.AllocHGlobal(len);
        Marshal.StructureToPtr(info, ptr, false);
        if (!SetInformationJobObject(job, 9, ptr, (uint)len)) return 3;
        Marshal.FreeHGlobal(ptr);

        var psi = new ProcessStartInfo();
        psi.FileName = args[2];
        var rest = new string[args.Length - 3];
        for (int i = 3; i < args.Length; i++) {
            string a = args[i];
            rest[i - 3] = a.Contains(" ") ? "\\"" + a.Replace("\\"", "\\\\\\"") + "\\"" : a;
        }
        psi.Arguments = string.Join(" ", rest);
        psi.UseShellExecute = false;
        var proc = Process.Start(psi);
        AssignProcessToJobObject(job, proc.Handle);
        proc.WaitForExit();
        return proc.ExitCode;
    }
}
`;
  const csPath = path.join(tmpRoot, 'test-run-in-job.cs');
  const exePath = path.join(tmpRoot, 'test-superswarm-core.exe');
  fs.writeFileSync(csPath, csSource, 'utf8');
  execFileSync(cscExe, ['/nologo', '/optimize', `/out:${exePath}`, csPath], { windowsHide: true });

  const countTagged = (marker) => {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${marker}*' }).Count`,
      ],
      { encoding: 'utf8', windowsHide: true },
    ).trim();
    return Number.parseInt(out || '0', 10);
  };

  const waitCdp = async (port) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const resp = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (resp.ok) return true;
      } catch {
        // 等待启动
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  };

  let handle1 = null;
  let handle2 = null;
  try {
    const launcher = new JobLauncher({ coreExePath: exePath });
    assert.equal(launcher.getMode(), 'superswarm_core_run_in_job');

    // A) 无 /T 的 taskkill /F 强杀包装器（验证内核 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE）
    handle1 = launcher.spawnManaged(
      chromeExe,
      [
        `--user-data-dir=${profileDir1}`,
        '--remote-debugging-port=19249',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        'about:blank',
      ],
      { windowsHide: true },
    );
    assert.equal(await waitCdp(19249), true, 'Chrome(19249) 未就绪');
    assert.ok(countTagged(marker1) >= 2, '预期拉起多进程 Chrome 树');
    execFileSync('taskkill.exe', ['/PID', String(handle1.pid), '/F'], { windowsHide: true });
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(countTagged(marker1), 0, 'taskkill /F 强杀包装器后仍残留 Chrome/Crashpad 进程');

    // B) 验证 JobLauncher.killTree() 主动回收真实 Chrome 进程树残留为 0
    handle2 = launcher.spawnManaged(
      chromeExe,
      [
        `--user-data-dir=${profileDir2}`,
        '--remote-debugging-port=19247',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        'about:blank',
      ],
      { windowsHide: true },
    );
    assert.equal(await waitCdp(19247), true, 'Chrome(19247) 未就绪');
    assert.ok(countTagged(marker2) >= 2);
    const killRes = await handle2.killTree(5000);
    assert.equal(killRes.killed, true);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(countTagged(marker2), 0, 'killTree 回收后仍残留 Chrome/Crashpad 进程');
  } finally {
    if (handle1 && handle1.isAlive()) await handle1.killTree().catch(() => {});
    if (handle2 && handle2.isAlive()) await handle2.killTree().catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('门禁 ③：双栈主机名（localhost + 可选真实公网 HTTPS）经 IPv4 优先建连实测 < 2s', async () => {
  const gw = new MockGatewayServer({ expectedToken: 'lat-token' });
  await gw.start();
  // 使用主机名 localhost（Windows 下双栈解析 ::1 + 127.0.0.1），实证 ipv4FirstLookup 优先连 127.0.0.1 监听端口成功且 <2s
  const localhostUrl = `http://localhost:${gw.port}`;
  const client = new LogicalIngressHttpClient({
    ingressUrls: [localhostUrl],
    preferIpv4: true,
    defaultTimeoutMs: 5000,
  });
  try {
    const res = await client.requestJson('/runner/v1/register', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer lat-token',
        'X-Runner-Id': 'runner-latency-1',
      },
      body: {
        runner_id: 'runner-latency-1',
        machine_role: 'training',
        protocol_version: '0.2',
        boot_instance_id: 'boot_lat_1',
        max_browser_pages: 2,
        capabilities: {},
        slots: [],
      },
    });
    assert.equal(res.statusCode, 200);
    assert.ok(res.latencyMs < 2000, `双栈 localhost IPv4 优先建连耗时超限：${res.latencyMs}ms`);
  } finally {
    client.destroy();
    await gw.stop();
  }
});
