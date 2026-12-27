import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoSandbox = path.resolve(__dirname, "..", "..");
const runnerSource = path.join(repoSandbox, "native", "windows-job-runner.cs");

const isWin = process.platform === "win32";
const cscPath = path.join(
    process.env.WINDIR || "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
);

let workDir = null;
let runnerExe = null;
let lockHelperExe = null;

function compileCSharp(sourcePath, outExe) {
    const res = spawnSync(
        cscPath,
        ["/nologo", "/optimize+", "/warnaserror+", "/platform:x64", "/target:exe", `/out:${outExe}`, sourcePath],
        { encoding: "utf8", windowsHide: true, timeout: 30_000 },
    );
    if (res.error) throw res.error;
    if (res.status !== 0) {
        throw new Error(`csc failed (exit=${res.status}): ${res.stdout}\n${res.stderr}`);
    }
    return outExe;
}

function ensureBinaries() {
    if (runnerExe && lockHelperExe) return;
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-wjr-test-"));
    runnerExe = process.env.TEST_WINDOWS_JOB_RUNNER_EXE
        ? path.resolve(process.env.TEST_WINDOWS_JOB_RUNNER_EXE)
        : compileCSharp(runnerSource, path.join(workDir, "windows-job-runner.exe"));

    const lockHelperCs = path.join(workDir, "lock-helper.cs");
    fs.writeFileSync(
        lockHelperCs,
        `using System;
using System.IO;
using System.Threading;
internal static class LockHelper {
    public static int Main(string[] args) {
        string path = args[0];
        int holdMs = int.Parse(args[1]);
        FileStream fs = null;
        for (int attempt = 0; attempt < 50; attempt++) {
            try {
                fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
                break;
            } catch (IOException) {
                Thread.Sleep(5);
            } catch (UnauthorizedAccessException) {
                Thread.Sleep(5);
            }
        }
        if (fs == null) throw new IOException("Could not acquire FileShare.Read lock on " + path);
        using (fs) {
            Console.WriteLine("LOCKED");
            Console.Out.Flush();
            if (holdMs > 0) {
                Thread.Sleep(holdMs);
            } else {
                Console.In.ReadLine();
            }
        }
        Console.WriteLine("UNLOCKED");
        Console.Out.Flush();
        return 0;
    }
}
`,
        "utf8",
    );
    lockHelperExe = compileCSharp(lockHelperCs, path.join(workDir, "lock-helper.exe"));
}

async function waitForFile(filePath, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fs.existsSync(filePath)) {
            try {
                const raw = fs.readFileSync(filePath, "utf8");
                if (raw.trim().startsWith("{")) return JSON.parse(raw);
            } catch {}
        }
        await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for valid JSON at ${filePath}`);
}

function startFileShareReadLock(filePath, holdMs) {
    const child = spawn(lockHelperExe, [filePath, String(holdMs)], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    const locked = new Promise((resolve, reject) => {
        let out = "";
        child.stdout.on("data", (d) => {
            out += d.toString("utf8");
            if (out.includes("LOCKED")) resolve();
        });
        child.once("exit", (code) => {
            if (!out.includes("LOCKED")) reject(new Error(`lock-helper exited ${code} before locking: ${stderr}`));
        });
        child.once("error", reject);
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const release = () => {
        try { child.stdin.write("\n"); child.stdin.end(); } catch {}
    };
    return { child, locked, exited, release };
}

function spawnRunner(metaPath, controlPath, memoryMB, nodeCode) {
    const child = spawn(
        runnerExe,
        [
            "--memory-mb", String(memoryMB),
            "--metadata", metaPath,
            "--control-file", controlPath,
            "--cwd", workDir,
            "--", process.execPath, "-e", nodeCode,
        ],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    const done = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, stdout, stderr }));
    });
    return { child, done, getStdout: () => stdout, getStderr: () => stderr };
}

function isPidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err && err.code === "EPERM";
    }
}

test.before(() => {
    if (!isWin) return;
    ensureBinaries();
});

test.after(() => {
    if (workDir) {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
});

test("mid-run FileShare.Read lock across 100ms metadata refresh never kills live child", { skip: !isWin }, async () => {
    const metaPath = path.join(workDir, "mid-lock.json");
    const controlPath = metaPath + ".control";
    const goFlag = path.join(workDir, "mid-lock.go");
    let exitedEarly = false;
    const run = spawnRunner(
        metaPath,
        controlPath,
        256,
        `const fs = require('node:fs');
const flag = ${JSON.stringify(goFlag)};
const t = setInterval(() => {
  if (fs.existsSync(flag)) { clearInterval(t); console.log('ALIVE_DONE'); process.exit(42); }
}, 15);
setTimeout(() => { process.exit(99); }, 10000);`,
    );
    run.done.then(() => { exitedEarly = true; });

    const initial = await waitForFile(metaPath);
    assert.equal(initial.commandStarted, true);

    // 确定性握手：持 FileShare.Read 横跨 >=2 次 100ms 刷新后断言子进程仍存活，再写 goFlag 放行退出
    const lock = startFileShareReadLock(metaPath, 320);
    await lock.locked;
    await lock.exited;
    assert.equal(exitedEarly, false, "child must still be alive after FileShare.Read lock across 100ms refreshes");
    fs.writeFileSync(goFlag, "go", "utf8");

    const result = await run.done;
    const finalMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    assert.equal(result.code, 42, `runner killed live child! stderr=${result.stderr} meta=${JSON.stringify(finalMeta)}`);
    assert.match(result.stdout, /ALIVE_DONE/);
    assert.equal(finalMeta.commandStarted, true);
    assert.equal(finalMeta.childExitCode, 42);
    assert.equal(finalMeta.memoryLimitHit, false);
    assert.equal(finalMeta.cancelRequested, false);
    assert.equal(finalMeta.terminalConfirmed, true);
    assert.equal(finalMeta.activeProcessesAtRelease, 0);
    assert.equal(finalMeta.cleanupState, "released");
    assert.equal(finalMeta.startErrorCode, null);
    assert.equal(finalMeta.cleanupErrorCode, null);
    assert.ok(finalMeta.peakMemoryBytes > 0);
    assert.deepEqual(
        fs.readdirSync(workDir).filter((n) => n.startsWith("mid-lock.json.tmp-")),
        [],
        "no temporary metadata files should remain",
    );
});

test("final metadata write retries across transient FileShare.Read lock and confirms terminal record", { skip: !isWin }, async () => {
    const metaPath = path.join(workDir, "final-transient-lock.json");
    const controlPath = metaPath + ".control";
    const goFlag = path.join(workDir, "final-transient.go");
    const run = spawnRunner(
        metaPath,
        controlPath,
        256,
        `const fs = require('node:fs');
const flag = ${JSON.stringify(goFlag)};
const t = setInterval(() => {
  if (fs.existsSync(flag)) { clearInterval(t); console.log('FINAL_RETRY_OK'); process.exit(7); }
}, 10);
setTimeout(() => { process.exit(99); }, 10000);`,
    );

    await waitForFile(metaPath);
    // 确定性握手：先确认 FileShare.Read 锁已真正持有，再放行子进程立即退出撞入 finally 终态写，350ms 后松锁
    const lock = startFileShareReadLock(metaPath, 350);
    await lock.locked;
    fs.writeFileSync(goFlag, "go", "utf8");
    await lock.exited;

    const result = await run.done;
    const finalMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    assert.equal(result.code, 7, `expected child exit 7 after final retry, stderr=${result.stderr} meta=${JSON.stringify(finalMeta)}`);
    assert.match(result.stdout, /FINAL_RETRY_OK/);
    assert.equal(finalMeta.commandStarted, true);
    assert.equal(finalMeta.childExitCode, 7);
    assert.equal(finalMeta.terminalConfirmed, true);
    assert.equal(finalMeta.activeProcessesAtRelease, 0);
    assert.equal(finalMeta.cleanupState, "released");
    assert.deepEqual(
        fs.readdirSync(workDir).filter((n) => n.startsWith("final-transient-lock.json.tmp-")),
        [],
        "no temporary metadata files should remain",
    );
});

test("persistent final metadata lock fails visibly with exit 250 and diagnostic while still releasing job tree", { skip: !isWin }, async () => {
    const metaPath = path.join(workDir, "final-persistent-lock.json");
    const controlPath = metaPath + ".control";
    const goFlag = path.join(workDir, "final-persistent.go");
    const run = spawnRunner(
        metaPath,
        controlPath,
        256,
        `const fs = require('node:fs');
const { spawn } = require('node:child_process');
const flag = ${JSON.stringify(goFlag)};
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { windowsHide: true, stdio: 'ignore' });
console.log('PERSIST_GRANDCHILD_PID=' + child.pid);
const t = setInterval(() => {
  if (fs.existsSync(flag)) { clearInterval(t); console.log('CHILD_DONE_ZERO'); process.exit(0); }
}, 10);
setTimeout(() => { process.exit(99); }, 10000);`,
    );

    await waitForFile(metaPath);
    const deadline = Date.now() + 3000;
    let grandchildPid = 0;
    while (Date.now() < deadline) {
        const m = run.getStdout().match(/PERSIST_GRANDCHILD_PID=(\d+)/);
        if (m) {
            grandchildPid = Number(m[1]);
            break;
        }
        await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(grandchildPid > 0, `grandchild pid missing: ${run.getStdout()}`);

    // 确定性握手：先持久持有 FileShare.Read 锁，再放行子进程退出，验证写失败绝不静默伪装成功且孙进程仍被彻底清理
    const lock = startFileShareReadLock(metaPath, 0);
    await lock.locked;
    try {
        fs.writeFileSync(goFlag, "go", "utf8");
        const result = await run.done;
        assert.equal(result.code, 250, `persistent final metadata write failure must be distinguishable via exit 250, got ${result.code}, stderr=${result.stderr}`);
        assert.match(result.stderr, /WINDOWS_JOB_RUNNER_METADATA_WRITE_ERROR:\s*hresult=0x[0-9A-F]{8}/);
        assert.match(result.stderr, /WINDOWS_JOB_RUNNER_ERROR:/);
        assert.match(result.stdout, /CHILD_DONE_ZERO/);
        assert.equal(isPidAlive(grandchildPid), false, `grandchild pid ${grandchildPid} survived final metadata write failure!`);
        // 原文件仍为可读 JSON（未被半截破坏），且 terminalConfirmed 仍为 false
        const preserved = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        assert.equal(preserved.commandStarted, true);
        assert.equal(preserved.terminalConfirmed, false);
        assert.deepEqual(
            fs.readdirSync(workDir).filter((n) => n.startsWith("final-persistent-lock.json.tmp-")),
            [],
            "no temporary metadata files should remain after failed retries",
        );
    } finally {
        lock.release();
        await lock.exited;
    }
});

test("memory limit enforcement still terminates job tree with exit 137 and confirmed cleanup", { skip: !isWin }, async () => {
    const metaPath = path.join(workDir, "mem-limit.json");
    const controlPath = metaPath + ".control";
    const run = spawnRunner(
        metaPath,
        controlPath,
        32,
        "const chunks = []; while (true) { const b = Buffer.alloc(4 * 1024 * 1024, 1); chunks.push(b); }",
    );

    const result = await run.done;
    const finalMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    assert.equal(result.code, 137, `expected 137 on memory limit, got ${result.code}, stderr=${result.stderr} meta=${JSON.stringify(finalMeta)}`);
    assert.equal(finalMeta.memoryLimitHit, true);
    assert.equal(finalMeta.terminalConfirmed, true);
    assert.equal(finalMeta.activeProcessesAtRelease, 0);
    assert.equal(finalMeta.cleanupState, "released");
});

test("cancellation control file still terminates entire descendant process tree cleanly with exit 130", { skip: !isWin }, async () => {
    const metaPath = path.join(workDir, "cancel-tree.json");
    const controlPath = metaPath + ".control";
    const run = spawnRunner(
        metaPath,
        controlPath,
        256,
        `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { windowsHide: true, stdio: 'ignore' });
console.log('GRANDCHILD_PID=' + child.pid);
setTimeout(() => {}, 30000);`,
    );

    await waitForFile(metaPath);
    // 等待孙进程 PID 输出
    const deadline = Date.now() + 5000;
    let grandchildPid = 0;
    while (Date.now() < deadline) {
        const m = run.getStdout().match(/GRANDCHILD_PID=(\d+)/);
        if (m) {
            grandchildPid = Number(m[1]);
            break;
        }
        await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(grandchildPid > 0, `grandchild pid not reported: stdout=${run.getStdout()} stderr=${run.getStderr()}`);
    assert.equal(isPidAlive(grandchildPid), true);

    fs.writeFileSync(controlPath, "cancel", "utf8");
    const result = await run.done;
    const finalMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    assert.equal(result.code, 130, `expected 130 on cancel, got ${result.code}, stderr=${result.stderr} meta=${JSON.stringify(finalMeta)}`);
    assert.equal(finalMeta.cancelRequested, true);
    assert.equal(finalMeta.terminalConfirmed, true);
    assert.equal(finalMeta.activeProcessesAtRelease, 0);
    assert.equal(finalMeta.cleanupState, "released");
    assert.equal(isPidAlive(grandchildPid), false, `grandchild pid ${grandchildPid} survived job termination!`);
});
