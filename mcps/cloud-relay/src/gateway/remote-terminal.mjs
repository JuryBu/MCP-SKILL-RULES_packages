import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { createRelayError } from "../protocol.mjs";
import {
  MAX_WS_BACKPRESSURE_BYTES,
  WS_MAGIC_GUID,
  decodeWsFrames,
  encodeWsFrame,
  makeQueryParamGetter,
} from "./http-utils.mjs";

export const MAX_SESSIONS = 6;
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_COLS = 100;
const MIN_COLS = 20;
const MAX_COLS = 360;
const DEFAULT_ROWS = 30;
const MIN_ROWS = 5;
const MAX_ROWS = 140;
const MAX_INPUT_BYTES = 64 * 1024; // 64 KiB single write cap
const MAX_RING_BYTES = 512 * 1024; // 512 KiB per-session ring buffer cap
const MAX_RING_CHUNKS = 512; // 512 chunks per-session ring buffer cap
const MAX_POLL_WAIT_MS = 8_000;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 600;
const CLOSED_SESSION_RETENTION_MS = 2 * 60 * 1000;
const MAX_RETAINED_CLOSED_SESSIONS = 16;
const MAX_PROXIED_SESSIONS = 64;
const PROXIED_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_INITIAL_BYTES = 64 * 1024;
const ALLOWED_SHELLS = new Set(["powershell", "cmd", "bash", "sh"]);

function clampedInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === "" || typeof raw === "boolean") {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizeShortToken(raw, maxLen = 64) {
  return String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._:@/-]+/g, "_")
    .slice(0, maxLen);
}

function defaultOsShell() {
  return process.platform === "win32" ? "powershell" : "bash";
}

function killProcessTree(pid) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return;
  if (process.platform === "win32") {
    try {
      const killer = execFile(
        "taskkill.exe",
        ["/PID", String(numPid), "/T", "/F"],
        { windowsHide: true, timeout: 4_000 },
        (err) => {
          if (err) {
            try {
              process.kill(numPid, "SIGKILL");
            } catch {}
          }
        }
      );
      killer.unref?.();
    } catch {
      try {
        process.kill(numPid, "SIGKILL");
      } catch {}
    }
    return;
  }
  try {
    process.kill(-numPid, "SIGKILL");
  } catch {
    try {
      process.kill(numPid, "SIGKILL");
    } catch {}
  }
}

function killProcessTreeSync(pid) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return;
  if (process.platform === "win32") {
    try {
      execFileSync(
        "taskkill.exe",
        ["/PID", String(numPid), "/T", "/F"],
        { windowsHide: true, timeout: 1_500, stdio: "ignore" }
      );
    } catch {
      try {
        process.kill(numPid, "SIGKILL");
      } catch {}
    }
    return;
  }
  try {
    process.kill(-numPid, "SIGKILL");
  } catch {
    try {
      process.kill(numPid, "SIGKILL");
    } catch {}
  }
}

function killProcessTreeAsync(pid) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      try {
        const killer = execFile(
          "taskkill.exe",
          ["/PID", String(numPid), "/T", "/F"],
          { windowsHide: true, timeout: 4_000 },
          (err) => {
            if (err) {
              try {
                process.kill(numPid, "SIGKILL");
              } catch {}
            }
            resolve();
          }
        );
        killer.unref?.();
      } catch {
        try {
          process.kill(numPid, "SIGKILL");
        } catch {}
        resolve();
      }
    });
  }
  killProcessTree(numPid);
  return Promise.resolve();
}

function sliceTailUtf8Bytes(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ""), "utf8");
  if (buf.length <= maxBytes) return { text: String(text ?? ""), bytes: buf.length };
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) to avoid splitting a multi-byte character
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  const sliced = buf.subarray(start);
  return { text: sliced.toString("utf8"), bytes: sliced.length };
}

/**
 * Self-contained C# ConPTY host compiled and cached by Windows PowerShell 5.1 (.NET Framework 4.x).
 * Uses kernel32.dll CreatePseudoConsole / ResizePseudoConsole / ClosePseudoConsole + CreateProcessW
 * with exact x64/x86 STARTUPINFOEX, Job Object (KILL_ON_JOB_CLOSE) & PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE marshaling.
 * Wire protocol: UTF-8 no-BOM NDJSON with base64 payloads on stdin/stdout.
 */
const CONPTY_HOST_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

public sealed class CatLinkConPtyHost
{
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const int STARTF_USESTDHANDLES = 0x00000100;
    private const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint STILL_ACTIVE = 259;
    private const uint INFINITE = 0xFFFFFFFF;
    private const uint PIPE_BUFFER_SIZE = 65536;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const int MIN_COLS = 20;
    private const int MAX_COLS = 360;
    private const int MIN_ROWS = 5;
    private const int MAX_ROWS = 140;
    private const int MAX_INPUT_QUEUE_BYTES = 1024 * 1024;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    private struct COORD
    {
        public short X;
        public short Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)]
        public bool bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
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
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreatePipe(
        out IntPtr hReadPipe,
        out IntPtr hWritePipe,
        IntPtr lpPipeAttributes,
        uint nSize
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int CreatePseudoConsole(
        COORD size,
        IntPtr hInput,
        IntPtr hOutput,
        uint dwFlags,
        out IntPtr phPC
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int ResizePseudoConsole(
        IntPtr hPC,
        COORD size
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void ClosePseudoConsole(
        IntPtr hPC
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool InitializeProcThreadAttributeList(
        IntPtr lpAttributeList,
        int dwAttributeCount,
        int dwFlags,
        ref IntPtr lpSize
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UpdateProcThreadAttribute(
        IntPtr lpAttributeList,
        uint dwFlags,
        IntPtr Attribute,
        IntPtr lpValue,
        IntPtr cbSize,
        IntPtr lpPreviousValue,
        IntPtr lpReturnSize
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void DeleteProcThreadAttributeList(
        IntPtr lpAttributeList
    );

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation
    );

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(
        IntPtr lpJobAttributes,
        string lpName
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int JobObjectInfoClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo,
        uint cbJobObjectInfoLength
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(
        IntPtr hJob,
        IntPtr hProcess
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateJobObject(
        IntPtr hJob,
        uint uExitCode
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ReadFile(
        IntPtr hFile,
        byte[] lpBuffer,
        uint nNumberOfBytesToRead,
        out uint lpNumberOfBytesRead,
        IntPtr lpOverlapped
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WriteFile(
        IntPtr hFile,
        byte[] lpBuffer,
        uint nNumberOfBytesToWrite,
        out uint lpNumberOfBytesWritten,
        IntPtr lpOverlapped
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr hObject);

    private static readonly Regex OpRegex = new Regex("\"op\"\\s*:\\s*\"([a-zA-Z0-9_-]+)\"", RegexOptions.Compiled);
    private static readonly Regex B64Regex = new Regex("\"b64\"\\s*:\\s*\"([A-Za-z0-9+/=]*)\"", RegexOptions.Compiled);
    private static readonly Regex ColsRegex = new Regex("\"cols\"\\s*:\\s*(-?\\d+)", RegexOptions.Compiled);
    private static readonly Regex RowsRegex = new Regex("\"rows\"\\s*:\\s*(-?\\d+)", RegexOptions.Compiled);

    private readonly object stdoutLock = new object();
    private readonly object pcLock = new object();
    private readonly object inputQueueLock = new object();
    private readonly Queue<byte[]> inputQueue = new Queue<byte[]>();
    private int inputQueueBytes = 0;

    private IntPtr hPC = IntPtr.Zero;
    private IntPtr hJob = IntPtr.Zero;
    private IntPtr hPipeInWrite = IntPtr.Zero;
    private IntPtr hPipeOutRead = IntPtr.Zero;
    private IntPtr hProcess = IntPtr.Zero;
    private IntPtr hThread = IntPtr.Zero;
    private Thread inputWriteThread = null;
    private int shellPid = 0;
    private int parentPid = 0;
    private DateTime? parentStartTime = null;
    private int shutdownFlag = 0;
    private int exitEmitted = 0;

    private static string EscapeJson(string s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        StringBuilder sb = new StringBuilder(s.Length + 16);
        for (int i = 0; i < s.Length; i++)
        {
            char c = s[i];
            switch (c)
            {
                case '\\': sb.Append("\\\\"); break;
                case '"': sb.Append("\\\""); break;
                case '\r': sb.Append("\\r"); break;
                case '\n': sb.Append("\\n"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20)
                    {
                        sb.AppendFormat(CultureInfo.InvariantCulture, "\\u{0:x4}", (int)c);
                    }
                    else
                    {
                        sb.Append(c);
                    }
                    break;
            }
        }
        return sb.ToString();
    }

    private void EmitJson(string json)
    {
        lock (this.stdoutLock)
        {
            try
            {
                Console.Out.WriteLine(json);
                Console.Out.Flush();
            }
            catch
            {
            }
        }
    }

    private void EmitError(string code, string message)
    {
        EmitJson(string.Format(
            CultureInfo.InvariantCulture,
            "{{\"event\":\"error\",\"code\":\"{0}\",\"message\":\"{1}\"}}",
            EscapeJson(code),
            EscapeJson(message)
        ));
    }

    private void EmitExitOnce(int exitCode)
    {
        if (Interlocked.Exchange(ref this.exitEmitted, 1) != 0) return;
        EmitJson(string.Format(
            CultureInfo.InvariantCulture,
            "{{\"event\":\"exit\",\"exit_code\":{0}}}",
            exitCode
        ));
    }

    private static void SafeCloseHandle(ref IntPtr handle)
    {
        IntPtr h = Interlocked.Exchange(ref handle, IntPtr.Zero);
        if (h != IntPtr.Zero && h != INVALID_HANDLE_VALUE)
        {
            try { CloseHandle(h); } catch { }
        }
    }

    private static DateTime? TryGetProcessStartTime(int pid)
    {
        if (pid <= 0) return null;
        try
        {
            using (Process p = Process.GetProcessById(pid))
            {
                if (p.HasExited) return null;
                return p.StartTime;
            }
        }
        catch
        {
            return null;
        }
    }

    private bool IsParentAlive()
    {
        if (this.parentPid <= 0) return true;
        IntPtr hParent = IntPtr.Zero;
        try
        {
            hParent = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, this.parentPid);
            if (hParent == IntPtr.Zero) return false;
            uint code = 0;
            if (!GetExitCodeProcess(hParent, out code) || code != STILL_ACTIVE)
            {
                return false;
            }
        }
        catch
        {
            return false;
        }
        finally
        {
            if (hParent != IntPtr.Zero)
            {
                try { CloseHandle(hParent); } catch { }
            }
        }
        if (this.parentStartTime.HasValue)
        {
            try
            {
                using (Process p = Process.GetProcessById(this.parentPid))
                {
                    if (p.HasExited) return false;
                    if (p.StartTime != this.parentStartTime.Value) return false;
                }
            }
            catch (ArgumentException)
            {
                return false;
            }
            catch (InvalidOperationException)
            {
                return false;
            }
            catch
            {
            }
        }
        return true;
    }

    private static string ResolveCommandLine(string shellName)
    {
        string normalized = (shellName ?? "powershell").Trim().ToLowerInvariant();
        if (normalized == "cmd")
        {
            string comspec = Environment.GetEnvironmentVariable("ComSpec");
            return !string.IsNullOrEmpty(comspec) ? comspec : "cmd.exe";
        }
        if (normalized == "bash")
        {
            return "bash.exe";
        }
        if (normalized == "sh")
        {
            return "sh.exe";
        }
        return "powershell.exe -NoLogo";
    }

    private void ClosePseudoConsoleSafe()
    {
        IntPtr pcToClose = IntPtr.Zero;
        lock (this.pcLock)
        {
            pcToClose = this.hPC;
            this.hPC = IntPtr.Zero;
        }
        if (pcToClose != IntPtr.Zero)
        {
            try { ClosePseudoConsole(pcToClose); } catch { }
        }
    }

    private void EnqueueInput(byte[] data)
    {
        if (data == null || data.Length == 0) return;
        if (Volatile.Read(ref this.shutdownFlag) != 0) return;
        lock (this.inputQueueLock)
        {
            if (Volatile.Read(ref this.shutdownFlag) != 0) return;
            while (this.inputQueue.Count > 0 && this.inputQueueBytes + data.Length > MAX_INPUT_QUEUE_BYTES)
            {
                byte[] dropped = this.inputQueue.Dequeue();
                this.inputQueueBytes = Math.Max(0, this.inputQueueBytes - dropped.Length);
            }
            this.inputQueue.Enqueue(data);
            this.inputQueueBytes += data.Length;
            Monitor.Pulse(this.inputQueueLock);
        }
    }

    private void SignalInputQueueStop()
    {
        lock (this.inputQueueLock)
        {
            this.inputQueue.Clear();
            this.inputQueueBytes = 0;
            Monitor.PulseAll(this.inputQueueLock);
        }
    }

    private void InputWriteLoop()
    {
        try
        {
            while (true)
            {
                byte[] data = null;
                lock (this.inputQueueLock)
                {
                    while (this.inputQueue.Count == 0 && Volatile.Read(ref this.shutdownFlag) == 0)
                    {
                        Monitor.Wait(this.inputQueueLock, 250);
                    }
                    if (Volatile.Read(ref this.shutdownFlag) != 0)
                    {
                        return;
                    }
                    if (this.inputQueue.Count > 0)
                    {
                        data = this.inputQueue.Dequeue();
                        this.inputQueueBytes = Math.Max(0, this.inputQueueBytes - data.Length);
                    }
                }
                if (data == null || data.Length == 0) continue;

                int offset = 0;
                while (offset < data.Length)
                {
                    if (Volatile.Read(ref this.shutdownFlag) != 0) return;
                    IntPtr hWrite = this.hPipeInWrite;
                    if (hWrite == IntPtr.Zero) return;

                    int chunkLen = Math.Min(4096, data.Length - offset);
                    byte[] slice;
                    if (offset == 0 && chunkLen == data.Length)
                    {
                        slice = data;
                    }
                    else
                    {
                        slice = new byte[chunkLen];
                        Buffer.BlockCopy(data, offset, slice, 0, chunkLen);
                    }
                    uint written = 0;
                    bool ok = WriteFile(hWrite, slice, (uint)slice.Length, out written, IntPtr.Zero);
                    if (!ok || written == 0)
                    {
                        return;
                    }
                    offset += (int)written;
                }
            }
        }
        catch
        {
        }
    }

    private void HandleResize(int cols, int rows)
    {
        int safeCols = Math.Max(MIN_COLS, Math.Min(MAX_COLS, cols));
        int safeRows = Math.Max(MIN_ROWS, Math.Min(MAX_ROWS, rows));
        COORD sz = new COORD();
        sz.X = (short)safeCols;
        sz.Y = (short)safeRows;
        lock (this.pcLock)
        {
            if (this.hPC != IntPtr.Zero)
            {
                try { ResizePseudoConsole(this.hPC, sz); } catch { }
            }
        }
    }

    private void ForceShutdownAndExit(int exitCode)
    {
        if (Interlocked.Exchange(ref this.shutdownFlag, 1) != 0)
        {
            return;
        }
        SignalInputQueueStop();

        // 1. Kill entire Job Object process tree + root shell process BEFORE closing ConPTY or handles
        try
        {
            IntPtr hj = this.hJob;
            if (hj != IntPtr.Zero)
            {
                try { TerminateJobObject(hj, (uint)exitCode); } catch { }
            }
        }
        catch { }

        try
        {
            IntPtr hp = this.hProcess;
            if (hp != IntPtr.Zero)
            {
                try { TerminateProcess(hp, (uint)exitCode); } catch { }
            }
        }
        catch { }

        // 2. Run ClosePseudoConsole with bounded wait so any blocked WriteFile/ReadFile unblocks immediately
        try
        {
            Thread closeThread = new Thread(ClosePseudoConsoleSafe);
            closeThread.IsBackground = true;
            closeThread.Start();
            closeThread.Join(400);
        }
        catch { }

        // 3. Close Job handle (triggers KILL_ON_JOB_CLOSE guarantee)
        SafeCloseHandle(ref this.hJob);

        // 4. Briefly join input writer (already unblocked by ClosePseudoConsole) without taking any write lock
        Thread wt = this.inputWriteThread;
        if (wt != null && wt != Thread.CurrentThread)
        {
            try { wt.Join(150); } catch { }
        }

        SafeCloseHandle(ref this.hPipeInWrite);
        SafeCloseHandle(ref this.hPipeOutRead);
        SafeCloseHandle(ref this.hThread);
        SafeCloseHandle(ref this.hProcess);

        EmitExitOnce(exitCode);
        Environment.Exit(0);
    }

    private void ReadOutputLoop()
    {
        byte[] buffer = new byte[4096];
        try
        {
            while (true)
            {
                IntPtr hRead = this.hPipeOutRead;
                if (hRead == IntPtr.Zero || Volatile.Read(ref this.shutdownFlag) != 0)
                {
                    break;
                }
                uint bytesRead = 0;
                bool ok = ReadFile(hRead, buffer, (uint)buffer.Length, out bytesRead, IntPtr.Zero);
                if (!ok || bytesRead == 0)
                {
                    break;
                }
                string b64 = Convert.ToBase64String(buffer, 0, (int)bytesRead);
                EmitJson("{\"event\":\"output\",\"b64\":\"" + b64 + "\"}");
            }
        }
        catch
        {
        }
    }

    private void StdinLoop()
    {
        try
        {
            while (Volatile.Read(ref this.shutdownFlag) == 0)
            {
                string line = Console.In.ReadLine();
                if (line == null)
                {
                    ForceShutdownAndExit(0);
                    return;
                }
                string trimmed = line.Trim();
                if (trimmed.Length == 0) continue;

                Match opMatch = OpRegex.Match(trimmed);
                if (!opMatch.Success) continue;
                string op = opMatch.Groups[1].Value;

                if (op == "input")
                {
                    Match b64Match = B64Regex.Match(trimmed);
                    if (b64Match.Success && b64Match.Groups[1].Value.Length > 0)
                    {
                        try
                        {
                            byte[] raw = Convert.FromBase64String(b64Match.Groups[1].Value);
                            EnqueueInput(raw);
                        }
                        catch
                        {
                        }
                    }
                }
                else if (op == "resize")
                {
                    Match cm = ColsRegex.Match(trimmed);
                    Match rm = RowsRegex.Match(trimmed);
                    if (cm.Success && rm.Success)
                    {
                        int c, r;
                        if (int.TryParse(cm.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out c) &&
                            int.TryParse(rm.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out r))
                        {
                            HandleResize(c, r);
                        }
                    }
                }
                else if (op == "close")
                {
                    ForceShutdownAndExit(0);
                    return;
                }
            }
        }
        catch
        {
            ForceShutdownAndExit(0);
        }
    }

    private void ParentWatchLoop()
    {
        try
        {
            while (Volatile.Read(ref this.shutdownFlag) == 0)
            {
                Thread.Sleep(500);
                if (Volatile.Read(ref this.shutdownFlag) != 0) return;
                if (!IsParentAlive())
                {
                    ForceShutdownAndExit(0);
                    return;
                }
            }
        }
        catch
        {
            ForceShutdownAndExit(0);
        }
    }

    public int Run(int cols, int rows, string shellName, string workingDir, int parentPidArg)
    {
        try
        {
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);
        }
        catch
        {
        }

        this.parentPid = parentPidArg;
        this.parentStartTime = TryGetProcessStartTime(parentPidArg);

        if (!IsParentAlive())
        {
            return 0;
        }

        int safeCols = Math.Max(MIN_COLS, Math.Min(MAX_COLS, cols));
        int safeRows = Math.Max(MIN_ROWS, Math.Min(MAX_ROWS, rows));

        IntPtr hPipeInRead = IntPtr.Zero;
        IntPtr hPipeOutWrite = IntPtr.Zero;
        IntPtr attrList = IntPtr.Zero;
        bool attrListInitialized = false;
        bool started = false;

        try
        {
            if (!CreatePipe(out hPipeInRead, out this.hPipeInWrite, IntPtr.Zero, PIPE_BUFFER_SIZE))
            {
                EmitError("TERMINAL_PIPE_FAILED", "CreatePipe(input) failed with win32=" + Marshal.GetLastWin32Error());
                return 2;
            }
            if (!CreatePipe(out this.hPipeOutRead, out hPipeOutWrite, IntPtr.Zero, PIPE_BUFFER_SIZE))
            {
                EmitError("TERMINAL_PIPE_FAILED", "CreatePipe(output) failed with win32=" + Marshal.GetLastWin32Error());
                return 2;
            }

            COORD size = new COORD();
            size.X = (short)safeCols;
            size.Y = (short)safeRows;

            int hr = CreatePseudoConsole(size, hPipeInRead, hPipeOutWrite, 0, out this.hPC);
            if (hr != 0 || this.hPC == IntPtr.Zero)
            {
                EmitError("TERMINAL_CONPTY_FAILED", string.Format(CultureInfo.InvariantCulture, "CreatePseudoConsole failed with HRESULT 0x{0:X8}", hr));
                return 3;
            }

            this.hJob = CreateJobObjectW(IntPtr.Zero, null);
            if (this.hJob != IntPtr.Zero)
            {
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION jobInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                jobInfo.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                uint infoLen = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                if (!SetInformationJobObject(this.hJob, JobObjectExtendedLimitInformation, ref jobInfo, infoLen))
                {
                    SafeCloseHandle(ref this.hJob);
                }
            }

            IntPtr lpSize = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);
            if (lpSize == IntPtr.Zero)
            {
                EmitError("TERMINAL_ATTR_FAILED", "InitializeProcThreadAttributeList(size) failed with win32=" + Marshal.GetLastWin32Error());
                return 4;
            }

            attrList = Marshal.AllocHGlobal(lpSize);
            if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize))
            {
                EmitError("TERMINAL_ATTR_FAILED", "InitializeProcThreadAttributeList(init) failed with win32=" + Marshal.GetLastWin32Error());
                return 4;
            }
            attrListInitialized = true;

            // IMPORTANT: For PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, lpValue is the HPCON handle value itself (not a pointer to it).
            if (!UpdateProcThreadAttribute(
                attrList,
                0,
                new IntPtr(PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE),
                this.hPC,
                new IntPtr(IntPtr.Size),
                IntPtr.Zero,
                IntPtr.Zero))
            {
                EmitError("TERMINAL_ATTR_FAILED", "UpdateProcThreadAttribute(PSEUDOCONSOLE) failed with win32=" + Marshal.GetLastWin32Error());
                return 5;
            }

            STARTUPINFOEX siEx = new STARTUPINFOEX();
            siEx.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            // CRITICAL: When hosted under redirected stdio pipes (Node child_process), setting
            // STARTF_USESTDHANDLES with null handles stops CreateProcessW from copying the parent's
            // redirected pipe handles into the child PEB, so the child binds to ConPTY CONIN$/CONOUT$.
            siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            siEx.StartupInfo.hStdInput = IntPtr.Zero;
            siEx.StartupInfo.hStdOutput = IntPtr.Zero;
            siEx.StartupInfo.hStdError = IntPtr.Zero;
            siEx.lpAttributeList = attrList;

            string cmdText = ResolveCommandLine(shellName);
            StringBuilder cmdLine = new StringBuilder(cmdText);
            string cwd = string.IsNullOrWhiteSpace(workingDir) ? null : workingDir;

            PROCESS_INFORMATION pi;
            bool created = CreateProcessW(
                null,
                cmdLine,
                IntPtr.Zero,
                IntPtr.Zero,
                false,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED,
                IntPtr.Zero,
                cwd,
                ref siEx,
                out pi
            );

            if (!created)
            {
                int err = Marshal.GetLastWin32Error();
                EmitError("TERMINAL_SPAWN_FAILED", "CreateProcessW(" + cmdText + ") failed with win32=" + err);
                return 6;
            }

            this.hProcess = pi.hProcess;
            this.hThread = pi.hThread;
            this.shellPid = pi.dwProcessId;

            if (this.hJob != IntPtr.Zero)
            {
                if (!AssignProcessToJobObject(this.hJob, this.hProcess))
                {
                    SafeCloseHandle(ref this.hJob);
                }
            }

            uint resumeRes = ResumeThread(this.hThread);
            if (resumeRes == 0xFFFFFFFF)
            {
                int err = Marshal.GetLastWin32Error();
                EmitError("TERMINAL_SPAWN_FAILED", "ResumeThread failed with win32=" + err);
                return 6;
            }

            started = true;
        }
        finally
        {
            if (attrListInitialized && attrList != IntPtr.Zero)
            {
                try { DeleteProcThreadAttributeList(attrList); } catch { }
            }
            if (attrList != IntPtr.Zero)
            {
                try { Marshal.FreeHGlobal(attrList); } catch { }
            }
            // Close our copies of the ConPTY-side pipe ends so EOF propagates cleanly on exit.
            SafeCloseHandle(ref hPipeInRead);
            SafeCloseHandle(ref hPipeOutWrite);

            if (!started)
            {
                IntPtr hj = this.hJob;
                if (hj != IntPtr.Zero)
                {
                    try { TerminateJobObject(hj, 1); } catch { }
                }
                IntPtr hp = this.hProcess;
                if (hp != IntPtr.Zero)
                {
                    try { TerminateProcess(hp, 1); } catch { }
                }
                ClosePseudoConsoleSafe();
                SafeCloseHandle(ref this.hJob);
                SafeCloseHandle(ref this.hPipeInWrite);
                SafeCloseHandle(ref this.hPipeOutRead);
                SafeCloseHandle(ref this.hThread);
                SafeCloseHandle(ref this.hProcess);
            }
        }

        EmitJson(string.Format(
            CultureInfo.InvariantCulture,
            "{{\"event\":\"ready\",\"pid\":{0}}}",
            this.shellPid
        ));

        Thread outputThread = new Thread(ReadOutputLoop);
        outputThread.IsBackground = true;
        outputThread.Start();

        this.inputWriteThread = new Thread(InputWriteLoop);
        this.inputWriteThread.IsBackground = true;
        this.inputWriteThread.Start();

        Thread stdinThread = new Thread(StdinLoop);
        stdinThread.IsBackground = true;
        stdinThread.Start();

        if (this.parentPid > 0)
        {
            Thread parentWatchThread = new Thread(ParentWatchLoop);
            parentWatchThread.IsBackground = true;
            parentWatchThread.Start();
        }

        // Wait until child shell exits naturally (or is terminated by ForceShutdownAndExit)
        WaitForSingleObject(this.hProcess, INFINITE);

        uint rawExitCode = 0;
        if (!GetExitCodeProcess(this.hProcess, out rawExitCode))
        {
            rawExitCode = 0;
        }
        int finalExitCode = unchecked((int)rawExitCode);

        // ClosePseudoConsole flushes remaining ConPTY output and closes the write end of hPipeOutRead
        ClosePseudoConsoleSafe();

        // Give outputThread a chance to drain trailing output before emitting exit event
        try { outputThread.Join(1500); } catch { }

        Interlocked.Exchange(ref this.shutdownFlag, 1);
        SignalInputQueueStop();

        IntPtr hJobFinal = this.hJob;
        if (hJobFinal != IntPtr.Zero)
        {
            try { TerminateJobObject(hJobFinal, (uint)finalExitCode); } catch { }
        }
        SafeCloseHandle(ref this.hJob);

        Thread wtFinal = this.inputWriteThread;
        if (wtFinal != null)
        {
            try { wtFinal.Join(150); } catch { }
        }

        SafeCloseHandle(ref this.hPipeInWrite);
        SafeCloseHandle(ref this.hPipeOutRead);
        SafeCloseHandle(ref this.hThread);
        SafeCloseHandle(ref this.hProcess);

        EmitExitOnce(finalExitCode);
        return 0;
    }

    public static int RunHost(int cols, int rows, string shellName, string workingDir, int parentPid)
    {
        CatLinkConPtyHost host = new CatLinkConPtyHost();
        return host.Run(cols, rows, shellName, workingDir, parentPid);
    }
}
`;

const CONPTY_CS_HASH = crypto
  .createHash("sha256")
  .update(CONPTY_HOST_CS)
  .digest("hex")
  .slice(0, 16);

function buildWin32ConPtyPsScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$dllPath = $env:CATLINK_PTY_DLL_PATH",
    "$csSource = @'",
    CONPTY_HOST_CS.trim(),
    "'@",
    "$loaded = $false",
    "if ($dllPath -and (Test-Path -LiteralPath $dllPath)) {",
    "  try {",
    "    Add-Type -Path $dllPath -ErrorAction Stop",
    "    if (('CatLinkConPtyHost' -as [type]) -ne $null) { $loaded = $true }",
    "  } catch {",
    "    $loaded = $false",
    "  }",
    "}",
    "if (-not $loaded) {",
    "  $tmpDll = $null",
    "  if ($dllPath) {",
    "    try {",
    "      $cacheDir = [System.IO.Path]::GetDirectoryName($dllPath)",
    "      if ($cacheDir -and -not (Test-Path -LiteralPath $cacheDir)) {",
    "        [void][System.IO.Directory]::CreateDirectory($cacheDir)",
    "      }",
    "      $tmpDll = \"$dllPath.tmp.$PID.$([Guid]::NewGuid().ToString('N').Substring(0, 8)).dll\"",
    "      Add-Type -TypeDefinition $csSource -OutputAssembly $tmpDll -ErrorAction Stop",
    "      try {",
    "        [System.IO.File]::Move($tmpDll, $dllPath)",
    "        $tmpDll = $null",
    "      } catch {",
    "        # Another concurrent host may have published the DLL first, or a stale corrupt file exists.",
    "        if (Test-Path -LiteralPath $dllPath) {",
    "          try {",
    "            Add-Type -Path $dllPath -ErrorAction Stop",
    "            if (('CatLinkConPtyHost' -as [type]) -ne $null) { $loaded = $true }",
    "          } catch {",
    "            try {",
    "              Remove-Item -LiteralPath $dllPath -Force -ErrorAction SilentlyContinue",
    "              [System.IO.File]::Move($tmpDll, $dllPath)",
    "              $tmpDll = $null",
    "            } catch {}",
    "          }",
    "        }",
    "      }",
    "      for ($attempt = 0; $attempt -lt 2 -and -not $loaded; $attempt++) {",
    "        if (Test-Path -LiteralPath $dllPath) {",
    "          try {",
    "            Add-Type -Path $dllPath -ErrorAction Stop",
    "            if (('CatLinkConPtyHost' -as [type]) -ne $null) { $loaded = $true }",
    "          } catch {",
    "            Start-Sleep -Milliseconds 50",
    "          }",
    "        }",
    "      }",
    "    } catch {",
    "      $loaded = $false",
    "    } finally {",
    "      if ($tmpDll -and (Test-Path -LiteralPath $tmpDll)) {",
    "        Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue",
    "      }",
    "    }",
    "  }",
    "}",
    "if (-not $loaded) {",
    "  Add-Type -TypeDefinition $csSource -ErrorAction Stop",
    "}",
    "$cols = 100",
    "if ($env:CATLINK_PTY_COLS) { [void][int]::TryParse($env:CATLINK_PTY_COLS, [ref]$cols) }",
    "$rows = 30",
    "if ($env:CATLINK_PTY_ROWS) { [void][int]::TryParse($env:CATLINK_PTY_ROWS, [ref]$rows) }",
    "$shell = if ($env:CATLINK_PTY_SHELL) { $env:CATLINK_PTY_SHELL } else { 'powershell' }",
    "$cwd = if ($env:CATLINK_PTY_CWD) { $env:CATLINK_PTY_CWD } else { '' }",
    "$parentPid = 0",
    "if ($env:CATLINK_PTY_PARENT_PID) { [void][int]::TryParse($env:CATLINK_PTY_PARENT_PID, [ref]$parentPid) }",
    "$code = [CatLinkConPtyHost]::RunHost($cols, $rows, $shell, $cwd, $parentPid)",
    "exit $code",
  ].join("\r\n");
}

function ensureWin32ConPtyCacheFiles() {
  const cacheDir = path.join(os.tmpdir(), "catlink-conpty-cache");
  const dllPath = path.join(cacheDir, `conpty-host-${CONPTY_CS_HASH}.dll`);
  const ps1Path = path.join(cacheDir, `conpty-host-${CONPTY_CS_HASH}.ps1`);
  fsSync.mkdirSync(cacheDir, { recursive: true });

  const expectedScript = buildWin32ConPtyPsScript();
  let needsWrite = true;
  try {
    const existing = fsSync.readFileSync(ps1Path, "utf8");
    if (existing === expectedScript) {
      needsWrite = false;
    }
  } catch {}

  if (needsWrite) {
    const tmpPs1 = path.join(
      cacheDir,
      `conpty-host-${CONPTY_CS_HASH}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}.ps1`
    );
    try {
      fsSync.writeFileSync(tmpPs1, expectedScript, "utf8");
      try {
        fsSync.renameSync(tmpPs1, ps1Path);
      } catch (renameErr) {
        try { fsSync.unlinkSync(tmpPs1); } catch {}
        if (!fsSync.existsSync(ps1Path)) {
          throw renameErr;
        }
      }
    } catch (err) {
      try { fsSync.unlinkSync(tmpPs1); } catch {}
      throw err;
    }
  }

  return { cacheDir, dllPath, ps1Path };
}

const POSIX_PYTHON_PTY_SCRIPT = String.raw`
import base64, errno, fcntl, json, os, pty, select, signal, struct, sys, termios, threading, time

cols = max(20, min(360, int(os.environ.get("CATLINK_PTY_COLS", "100"))))
rows = max(5, min(140, int(os.environ.get("CATLINK_PTY_ROWS", "30"))))
shell_name = (os.environ.get("CATLINK_PTY_SHELL") or "bash").strip().lower()
cwd = os.environ.get("CATLINK_PTY_CWD") or ""
parent_pid = int(os.environ.get("CATLINK_PTY_PARENT_PID", "0") or "0")

def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except Exception:
        pass

if shell_name == "sh":
    argv = ["/bin/sh", "-i"]
elif shell_name == "bash":
    argv = ["/bin/bash", "-i"] if os.path.exists("/bin/bash") else ["/bin/sh", "-i"]
else:
    argv = [os.environ.get("SHELL") or "/bin/sh", "-i"]

pid, master_fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = os.environ.get("TERM") or "xterm-256color"
    if cwd and os.path.isdir(cwd):
        try:
            os.chdir(cwd)
        except Exception:
            pass
    try:
        os.execvp(argv[0], argv)
    except Exception as exc:
        os.write(2, ("exec failed: " + str(exc) + "\n").encode("utf-8", "replace"))
        os._exit(127)

set_winsize(master_fd, rows, cols)
emit({"event": "ready", "pid": pid})

stop_flag = threading.Event()
exit_emitted = threading.Event()

def kill_child():
    try:
        os.killpg(pid, signal.SIGTERM)
    except Exception:
        try:
            os.kill(pid, signal.SIGTERM)
        except Exception:
            pass
    time.sleep(0.15)
    try:
        os.killpg(pid, signal.SIGKILL)
    except Exception:
        try:
            os.kill(pid, signal.SIGKILL)
        except Exception:
            pass

def drain_master():
    while True:
        try:
            rlist, _, _ = select.select([master_fd], [], [], 0)
            if master_fd not in rlist:
                break
            chunk = os.read(master_fd, 4096)
            if not chunk:
                break
            emit({"event": "output", "b64": base64.b64encode(chunk).decode("ascii")})
        except OSError:
            break

def stdin_loop():
    try:
        for raw in sys.stdin:
            if stop_flag.is_set():
                break
            line = raw.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            op = msg.get("op")
            if op == "input":
                b64 = msg.get("b64") or ""
                if b64:
                    data = base64.b64decode(b64)
                    mv = memoryview(data)
                    off = 0
                    while off < len(mv):
                        w = os.write(master_fd, mv[off:])
                        if w <= 0:
                            break
                        off += w
            elif op == "resize":
                c = max(20, min(360, int(msg.get("cols", cols))))
                r = max(5, min(140, int(msg.get("rows", rows))))
                set_winsize(master_fd, r, c)
                try:
                    os.killpg(pid, signal.SIGWINCH)
                except Exception:
                    pass
            elif op == "close":
                stop_flag.set()
                kill_child()
                break
    except Exception:
        pass
    finally:
        if not stop_flag.is_set():
            stop_flag.set()
            kill_child()

def parent_loop():
    while not stop_flag.is_set():
        time.sleep(0.5)
        if parent_pid > 0 and os.getppid() != parent_pid:
            stop_flag.set()
            kill_child()
            return

threading.Thread(target=stdin_loop, daemon=True).start()
if parent_pid > 0:
    threading.Thread(target=parent_loop, daemon=True).start()

while True:
    try:
        rlist, _, _ = select.select([master_fd], [], [], 0.25)
        if master_fd in rlist:
            chunk = os.read(master_fd, 4096)
            if not chunk:
                break
            emit({"event": "output", "b64": base64.b64encode(chunk).decode("ascii")})
    except OSError as exc:
        if exc.errno in (errno.EIO, errno.EBADF):
            break
        break
    if stop_flag.is_set():
        break
    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
            drain_master()
            stop_flag.set()
            try:
                os.close(master_fd)
            except Exception:
                pass
            if not exit_emitted.is_set():
                exit_emitted.set()
                emit({"event": "exit", "exit_code": int(code)})
            sys.exit(0)
    except ChildProcessError:
        break

stop_flag.set()
try:
    os.close(master_fd)
except Exception:
    pass
exit_code = 0
try:
    _, status = os.waitpid(pid, 0)
    exit_code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
except Exception:
    exit_code = 0
if not exit_emitted.is_set():
    exit_emitted.set()
    emit({"event": "exit", "exit_code": int(exit_code)})
`.trim();

function spawnPosixFallbackSh({ cols, rows, cwd, onData, onExit, onError }) {
  const emitter = new EventEmitter();
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  const child = spawn("/bin/sh", ["-i"], {
    cwd: cwd || undefined,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    env: { ...process.env, TERM: process.env.TERM || "xterm-256color" },
  });

  let closed = false;
  let exitNotified = false;
  let curCols = cols;
  let curRows = rows;
  let closePromise = null;
  let pendingInitial = [];
  let pendingInitialBytes = 0;

  const emitText = (text, buf) => {
    if (!text) return;
    if (typeof onData === "function") {
      try { onData(text, buf); } catch {}
    }
    if (emitter.listenerCount("data") > 0) {
      emitter.emit("data", text, buf);
    } else if (typeof onData !== "function" && pendingInitialBytes < MAX_PENDING_INITIAL_BYTES) {
      pendingInitial.push({ text, buf });
      pendingInitialBytes += buf.length;
    }
  };

  const makeDispatcher = (dec) => (buf) => {
    if (!buf || buf.length === 0) return;
    const text = dec.write(buf);
    if (text) emitText(text, buf);
  };

  child.stdout?.on("data", makeDispatcher(stdoutDecoder));
  child.stderr?.on("data", makeDispatcher(stderrDecoder));
  child.stdin?.on("error", () => {});

  const notifyExit = (code, signal) => {
    if (exitNotified) return;
    exitNotified = true;
    closed = true;
    for (const tail of [stdoutDecoder.end(), stderrDecoder.end()]) {
      if (tail) {
        emitText(tail, Buffer.from(tail, "utf8"));
      }
    }
    const ev = {
      exit_code: typeof code === "number" ? code : null,
      signal: signal ?? null,
      reason: signal ? `signal:${signal}` : "exited",
    };
    if (typeof onExit === "function") {
      try { onExit(ev); } catch {}
    }
    emitter.emit("exit", ev);
  };

  child.on("error", (err) => {
    if (typeof onError === "function") {
      try { onError(err); } catch {}
    }
    emitter.emit("error", err);
  });
  child.once("exit", (code, signal) => notifyExit(code, signal));

  const session = {
    pid: child.pid ?? null,
    hostPid: child.pid ?? null,
    shell: "sh",
    get cols() { return curCols; },
    get rows() { return curRows; },
    on(event, fn) {
      emitter.on(event, fn);
      if (event === "data" && pendingInitial.length > 0) {
        const items = pendingInitial;
        pendingInitial = [];
        pendingInitialBytes = 0;
        for (const it of items) {
          try { fn(it.text, it.buf); } catch {}
        }
      }
      return session;
    },
    off(event, fn) {
      emitter.off(event, fn);
      return session;
    },
    write(data) {
      if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return 0;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ""), "utf8");
      if (buf.length === 0) return 0;
      try {
        child.stdin.write(buf);
        return buf.length;
      } catch {
        return 0;
      }
    },
    resize(nextCols, nextRows) {
      curCols = clampedInt(nextCols, curCols, MIN_COLS, MAX_COLS);
      curRows = clampedInt(nextRows, curRows, MIN_ROWS, MAX_ROWS);
      return { cols: curCols, rows: curRows };
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = new Promise((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(t);
          resolve();
        };
        child.once("exit", finish);
        try { child.stdin?.end(); } catch {}
        killProcessTree(child.pid);
        const t = setTimeout(finish, 800);
        t.unref?.();
      });
      return closePromise;
    },
    isClosed() {
      return closed || child.exitCode !== null;
    },
  };
  return session;
}

/**
 * Spawns a real PTY session with zero node_modules dependencies:
 * - Windows: kernel32.dll ConPTY hosted inside hidden PowerShell 5.1 (.NET Framework C# P/Invoke)
 * - POSIX: Python3 pty host (with automatic /bin/sh -i fallback if python3 is unavailable)
 */
export async function spawnConPtySession({
  cols = DEFAULT_COLS,
  rows = DEFAULT_ROWS,
  shell = null,
  cwd = null,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  onData = null,
  onExit = null,
  onError = null,
} = {}) {
  const safeCols = clampedInt(cols, DEFAULT_COLS, MIN_COLS, MAX_COLS);
  const safeRows = clampedInt(rows, DEFAULT_ROWS, MIN_ROWS, MAX_ROWS);
  const safeTimeoutMs = clampedInt(readyTimeoutMs, DEFAULT_READY_TIMEOUT_MS, 1_500, 60_000);
  const requestedShell =
    typeof shell === "string" && shell.trim() ? shell.trim().toLowerCase() : defaultOsShell();

  if (!ALLOWED_SHELLS.has(requestedShell)) {
    throw createRelayError(
      "TERMINAL_INVALID",
      `Unsupported shell: ${sanitizeShortToken(requestedShell, 32)}`
    );
  }

  let resolvedCwd = "";
  if (typeof cwd === "string" && cwd.trim()) {
    resolvedCwd = path.resolve(cwd.trim());
    let cwdStat;
    try {
      cwdStat = fsSync.statSync(resolvedCwd);
    } catch {
      throw createRelayError("TERMINAL_INVALID", "Specified cwd does not exist");
    }
    if (!cwdStat.isDirectory()) {
      throw createRelayError("TERMINAL_INVALID", "Specified cwd must be a directory");
    }
  }

  const isWin32 = process.platform === "win32";
  const spawnEnv = {
    ...process.env,
    CATLINK_PTY_PARENT_PID: String(process.pid),
    CATLINK_PTY_COLS: String(safeCols),
    CATLINK_PTY_ROWS: String(safeRows),
    CATLINK_PTY_SHELL: requestedShell,
    CATLINK_PTY_CWD: resolvedCwd,
  };

  let child;
  try {
    if (isWin32) {
      const { dllPath, ps1Path } = ensureWin32ConPtyCacheFiles();
      spawnEnv.CATLINK_PTY_DLL_PATH = dllPath;
      child = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          ps1Path,
        ],
        {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: spawnEnv,
        }
      );
    } else {
      child = spawn("python3", ["-u", "-c", POSIX_PYTHON_PTY_SCRIPT], {
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
        env: spawnEnv,
      });
    }
  } catch (err) {
    if (!isWin32 && err?.code === "ENOENT") {
      return spawnPosixFallbackSh({
        cols: safeCols,
        rows: safeRows,
        cwd: resolvedCwd,
        onData,
        onExit,
        onError,
      });
    }
    throw createRelayError(
      "TERMINAL_SPAWN_FAILED",
      `Failed to spawn ConPTY host: ${err?.message ?? err}`
    );
  }

  const emitter = new EventEmitter();
  const decoder = new StringDecoder("utf8");
  const rl = readline.createInterface({ input: child.stdout });
  const stderrChunks = [];
  let shellPid = null;
  let curCols = safeCols;
  let curRows = safeRows;
  let closed = false;
  let exitNotified = false;
  let closePromise = null;
  let pendingInitial = [];
  let pendingInitialBytes = 0;

  child.stdin?.on("error", () => {});
  child.stderr?.on("data", (chunk) => {
    if (stderrChunks.length < 24) {
      stderrChunks.push(String(chunk));
    }
  });

  const writeHostJson = (obj) => {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const emitDataText = (text, rawBuf) => {
    if (!text) return;
    if (typeof onData === "function") {
      try { onData(text, rawBuf); } catch {}
    }
    if (emitter.listenerCount("data") > 0) {
      emitter.emit("data", text, rawBuf);
    } else if (typeof onData !== "function" && pendingInitialBytes < MAX_PENDING_INITIAL_BYTES) {
      pendingInitial.push({ text, buf: rawBuf });
      pendingInitialBytes += rawBuf.length;
    }
  };

  const notifyExitOnce = (exitCode, signal, reason) => {
    if (exitNotified) return;
    exitNotified = true;
    closed = true;
    try { rl.close(); } catch {}
    const tail = decoder.end();
    if (tail) {
      emitDataText(tail, Buffer.from(tail, "utf8"));
    }
    const ev = {
      exit_code: typeof exitCode === "number" && Number.isFinite(exitCode) ? exitCode : null,
      signal: signal ?? null,
      reason: reason || "exited",
    };
    if (typeof onExit === "function") {
      try { onExit(ev); } catch {}
    }
    emitter.emit("exit", ev);
  };

  const closeSession = () => {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = new Promise((resolve) => {
      const doneAll = async () => {
        // Ensure zero lingering child shell or host wrapper processes
        const kills = [];
        if (shellPid && shellPid > 0) {
          kills.push(killProcessTreeAsync(shellPid));
        }
        if (child.exitCode === null && child.pid) {
          kills.push(killProcessTreeAsync(child.pid));
        }
        if (kills.length > 0) {
          await Promise.allSettled(kills);
        }
        try { rl.close(); } catch {}
        resolve();
      };

      if (child.exitCode !== null) {
        void doneAll();
        return;
      }

      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(graceTimer);
        clearTimeout(hardTimer);
        void doneAll();
      };

      child.once("exit", finish);

      writeHostJson({ op: "close" });
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {}

      const graceTimer = setTimeout(() => {
        if (shellPid) killProcessTree(shellPid);
        if (child.exitCode === null && child.pid) {
          killProcessTree(child.pid);
          try { child.kill(); } catch {}
        }
      }, STOP_GRACE_MS);
      graceTimer.unref?.();

      const hardTimer = setTimeout(() => {
        finish();
      }, STOP_GRACE_MS + 1_500);
      hardTimer.unref?.();
    });
    return closePromise;
  };

  const session = {
    get pid() { return shellPid ?? child.pid ?? null; },
    get hostPid() { return child.pid ?? null; },
    shell: requestedShell,
    get cols() { return curCols; },
    get rows() { return curRows; },
    on(event, fn) {
      emitter.on(event, fn);
      if (event === "data" && pendingInitial.length > 0) {
        const items = pendingInitial;
        pendingInitial = [];
        pendingInitialBytes = 0;
        for (const it of items) {
          try { fn(it.text, it.buf); } catch {}
        }
      }
      return session;
    },
    off(event, fn) {
      emitter.off(event, fn);
      return session;
    },
    write(data) {
      if (closed || child.exitCode !== null) return 0;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ""), "utf8");
      if (buf.length === 0) return 0;
      const ok = writeHostJson({ op: "input", b64: buf.toString("base64") });
      return ok ? buf.length : 0;
    },
    resize(nextCols, nextRows) {
      curCols = clampedInt(nextCols, curCols, MIN_COLS, MAX_COLS);
      curRows = clampedInt(nextRows, curRows, MIN_ROWS, MAX_ROWS);
      if (!closed && child.exitCode === null) {
        writeHostJson({ op: "resize", cols: curCols, rows: curRows });
      }
      return { cols: curCols, rows: curRows };
    },
    close: closeSession,
    isClosed() {
      return closed || child.exitCode !== null;
    },
  };

  return await new Promise((resolve, reject) => {
    let settled = false;

    const failBeforeReady = (code, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimer);
      closed = true;
      try { rl.close(); } catch {}
      writeHostJson({ op: "close" });
      try { child.stdin?.end(); } catch {}
      if (shellPid) killProcessTree(shellPid);
      if (child.pid) killProcessTree(child.pid);
      try { child.kill(); } catch {}
      reject(createRelayError(code, message));
    };

    const readyTimer = setTimeout(() => {
      const detail = stderrChunks.join("").trim().slice(0, 500);
      failBeforeReady(
        "TERMINAL_START_TIMEOUT",
        `Timed out after ${safeTimeoutMs}ms waiting for ConPTY host ready event${detail ? `: ${detail}` : ""}`
      );
    }, safeTimeoutMs);
    readyTimer.unref?.();

    rl.on("line", (rawLine) => {
      const trimmed = String(rawLine ?? "").trim();
      if (!trimmed.startsWith("{")) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!ev || typeof ev !== "object") return;

      if (ev.event === "ready") {
        const parsedPid = Number(ev.pid);
        shellPid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : child.pid ?? null;
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          resolve(session);
        }
        return;
      }

      if (ev.event === "output") {
        if (typeof ev.b64 === "string" && ev.b64.length > 0) {
          try {
            const rawBuf = Buffer.from(ev.b64, "base64");
            if (rawBuf.length > 0) {
              const text = decoder.write(rawBuf);
              if (text) emitDataText(text, rawBuf);
            }
          } catch {}
        }
        return;
      }

      if (ev.event === "exit") {
        const code = Number.isFinite(Number(ev.exit_code)) ? Math.trunc(Number(ev.exit_code)) : 0;
        if (!settled) {
          failBeforeReady("TERMINAL_EXITED_EARLY", `ConPTY shell exited before ready (exit_code=${code})`);
        } else {
          notifyExitOnce(code, null, "shell_exited");
        }
        return;
      }

      if (ev.event === "error") {
        const errCode = typeof ev.code === "string" && ev.code ? ev.code : "TERMINAL_SPAWN_FAILED";
        const errMsg = typeof ev.message === "string" && ev.message ? ev.message : "ConPTY host error";
        if (!settled) {
          failBeforeReady(errCode, errMsg);
        } else {
          const err = createRelayError(errCode, errMsg);
          if (typeof onError === "function") {
            try { onError(err); } catch {}
          }
          emitter.emit("error", err);
        }
      }
    });

    child.on("error", (err) => {
      if (!settled && !isWin32 && err?.code === "ENOENT") {
        settled = true;
        clearTimeout(readyTimer);
        try { rl.close(); } catch {}
        resolve(
          spawnPosixFallbackSh({
            cols: safeCols,
            rows: safeRows,
            cwd: resolvedCwd,
            onData,
            onExit,
            onError,
          })
        );
        return;
      }
      if (!settled) {
        failBeforeReady("TERMINAL_SPAWN_FAILED", `ConPTY host spawn error: ${err?.message ?? err}`);
      } else {
        if (typeof onError === "function") {
          try { onError(err); } catch {}
        }
        notifyExitOnce(null, null, "host_error");
      }
    });

    child.once("exit", (code, signal) => {
      if (!settled) {
        const stderrText = stderrChunks.join("").trim().slice(0, 600);
        const detail = stderrText ? `: ${stderrText}` : "";
        failBeforeReady(
          "TERMINAL_SPAWN_FAILED",
          `ConPTY host exited before ready (code=${code}, signal=${signal})${detail}`
        );
      } else {
        notifyExitOnce(typeof code === "number" ? code : null, signal, "host_exited");
      }
    });
  });
}

/**
 * Zero-VRAM real PTY remote terminal coordinator:
 * - Native Windows ConPTY (via kernel32.dll P/Invoke in hidden PowerShell 5.1) & POSIX PTY fallback
 * - Bounded per-session output ring buffer (512 KiB / 512 chunks) with monotonic seq numbers
 * - Dual transport: real-time WS `/ws/terminal` AND 5G HTTP long-polling `GET /api/v1/terminal/poll`
 * - Transparent cross-machine proxying over peerSync.callPeerRpc (both HTTP/5G RPC and WS relay)
 */
export class CatLinkRemoteTerminal {
  #pool;
  #peerSync = null;
  #deviceId;
  #matchesLocalDevice;
  #enabled;
  #rateLimitDisabled;
  #idleTimeoutMs;
  #maxSessions;
  #sessionSpawner;

  #sessions = new Map(); // sessionId -> local session record
  #openingCount = 0;
  #proxiedSessions = new Map(); // sessionId -> { machine_id, device_id, created_at_ms }
  #wsClients = new Set(); // active WS client records (both local & proxied)
  #proxiedRelays = new Set(); // active remote WS relay controllers
  #rateBuckets = new Map();
  #onProcessExitBound;
  #closed = false;

  constructor({
    pool,
    peerSync = null,
    deviceId,
    matchesLocalDevice,
    terminalEnabled = true,
    rateLimitDisabled = false,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    maxSessions = MAX_SESSIONS,
    sessionSpawner = null,
  } = {}) {
    this.#pool = pool ?? null;
    this.#peerSync = peerSync ?? null;
    this.#deviceId = sanitizeShortToken(deviceId || `dev_${pool?.machineId || "local"}`, 48) || "dev_local";
    this.#matchesLocalDevice =
      typeof matchesLocalDevice === "function"
        ? matchesLocalDevice
        : (id) => !id || id === this.#deviceId || id === this.#pool?.machineId || id === this.#pool?.peerId;
    this.#enabled = terminalEnabled !== false;
    this.#rateLimitDisabled = rateLimitDisabled === true;
    this.#idleTimeoutMs = clampedInt(idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS, 5_000, 24 * 60 * 60 * 1000);
    this.#maxSessions = clampedInt(maxSessions, MAX_SESSIONS, 1, 32);
    this.#sessionSpawner = typeof sessionSpawner === "function" ? sessionSpawner : spawnConPtySession;

    this.#onProcessExitBound = () => {
      for (const rec of this.#sessions.values()) {
        try {
          if (rec.pty?.pid) killProcessTreeSync(rec.pty.pid);
          if (rec.pty?.hostPid && rec.pty.hostPid !== rec.pty.pid) killProcessTreeSync(rec.pty.hostPid);
        } catch {}
      }
    };
    process.once("exit", this.#onProcessExitBound);
  }

  get enabled() {
    return this.#enabled;
  }

  get activeSessionCount() {
    let count = 0;
    for (const rec of this.#sessions.values()) {
      if (!rec.closed) count += 1;
    }
    return count;
  }

  setPeerSync(peerSync) {
    this.#peerSync = peerSync ?? null;
  }

  resetForStart() {
    this.#closed = false;
    process.off("exit", this.#onProcessExitBound);
    process.once("exit", this.#onProcessExitBound);
  }

  getCapabilities() {
    return {
      terminal_supported: this.#enabled,
      os_shell: defaultOsShell(),
    };
  }

  #checkRateLimit(bucket, maxPerWindow, windowMs = 10_000) {
    if (this.#rateLimitDisabled) return true;
    const now = Date.now();
    const cur = this.#rateBuckets.get(bucket);
    if (!cur || now - cur.windowStartMs >= windowMs) {
      this.#rateBuckets.set(bucket, { windowStartMs: now, count: 1 });
      return true;
    }
    if (cur.count >= maxPerWindow) return false;
    cur.count += 1;
    return true;
  }

  #recordProxiedSession(sessionId, { machineId, deviceId }) {
    if (!sessionId || !machineId) return;
    const nowMs = Date.now();
    for (const [k, v] of this.#proxiedSessions.entries()) {
      if (nowMs - Number(v?.created_at_ms ?? 0) > PROXIED_SESSION_TTL_MS) {
        this.#proxiedSessions.delete(k);
      }
    }
    this.#proxiedSessions.delete(sessionId);
    this.#proxiedSessions.set(sessionId, {
      machine_id: machineId,
      device_id: deviceId || `dev_${machineId}`,
      created_at_ms: nowMs,
    });
    while (this.#proxiedSessions.size > MAX_PROXIED_SESSIONS) {
      const oldest = this.#proxiedSessions.keys().next().value;
      if (oldest === undefined) break;
      this.#proxiedSessions.delete(oldest);
    }
  }

  #resolveRouting({ deviceId = "", hostId = "", sessionId = "", isProxied = false } = {}) {
    const explicitTarget = String(deviceId || hostId || "").trim();
    if (explicitTarget) {
      if (this.#matchesLocalDevice(explicitTarget)) {
        return { local: true, peer: null };
      }
      const remotePeer = this.#peerSync?.getRemotePeer?.(explicitTarget);
      if (remotePeer && !isProxied) {
        return {
          local: false,
          peer: {
            machine_id: remotePeer.machine_id,
            device_id: remotePeer.device_id || explicitTarget,
          },
        };
      }
      throw createRelayError("DEVICE_NOT_FOUND", `Unknown remote device: ${sanitizeShortToken(explicitTarget, 64)}`);
    }

    if (sessionId) {
      if (this.#sessions.has(sessionId)) {
        return { local: true, peer: null };
      }
      if (!isProxied) {
        const proxied = this.#proxiedSessions.get(sessionId);
        if (proxied) {
          return {
            local: false,
            peer: {
              machine_id: proxied.machine_id,
              device_id: proxied.device_id,
            },
          };
        }
      }
    }

    return { local: true, peer: null };
  }

  #touchSession(rec) {
    if (!rec || rec.closed) return;
    rec.lastActivityAtMs = Date.now();
    if (rec.idleTimer) {
      clearTimeout(rec.idleTimer);
    }
    rec.idleTimer = setTimeout(() => {
      rec.idleTimer = null;
      void this.#terminateLocalSession(rec, { removeImmediately: false, exitCode: null });
    }, this.#idleTimeoutMs);
    rec.idleTimer.unref?.();
  }

  #scheduleRetentionCleanup(rec) {
    if (!rec || rec.retentionTimer) return;
    rec.retentionTimer = setTimeout(() => {
      rec.retentionTimer = null;
      if (this.#sessions.get(rec.sessionId) === rec) {
        this.#sessions.delete(rec.sessionId);
      }
    }, CLOSED_SESSION_RETENTION_MS);
    rec.retentionTimer.unref?.();
    this.#pruneRetainedClosedSessions();
  }

  #pruneRetainedClosedSessions() {
    const closedRecs = [];
    for (const rec of this.#sessions.values()) {
      if (rec.closed) closedRecs.push(rec);
    }
    if (closedRecs.length <= MAX_RETAINED_CLOSED_SESSIONS) return;
    closedRecs.sort((a, b) => (a.closedAtMs || a.createdAtMs || 0) - (b.closedAtMs || b.createdAtMs || 0));
    const excess = closedRecs.length - MAX_RETAINED_CLOSED_SESSIONS;
    for (let i = 0; i < excess; i += 1) {
      const oldest = closedRecs[i];
      if (!oldest) continue;
      oldest.deleted = true;
      if (oldest.retentionTimer) {
        clearTimeout(oldest.retentionTimer);
        oldest.retentionTimer = null;
      }
      if (this.#sessions.get(oldest.sessionId) === oldest) {
        this.#sessions.delete(oldest.sessionId);
      }
    }
  }

  #wakePollWaiters(rec) {
    if (!rec || rec.pollWaiters.size === 0) return;
    const waiters = [...rec.pollWaiters];
    rec.pollWaiters.clear();
    for (const wake of waiters) {
      try { wake(); } catch {}
    }
  }

  #sendWsJson(client, obj) {
    if (!client || client.closed || client.socket.destroyed || !client.socket.writable) return false;
    if (client.socket.writableLength > MAX_WS_BACKPRESSURE_BYTES) {
      client.closed = true;
      try { client.socket.destroy(); } catch {}
      return false;
    }
    try {
      client.socket.write(encodeWsFrame(0x1, JSON.stringify(obj)));
      return true;
    } catch {
      return false;
    }
  }

  #appendSessionOutput(rec, text) {
    if (!rec || !text) return;
    const bounded = sliceTailUtf8Bytes(text, MAX_RING_BYTES);
    if (!bounded.text) return;

    const seq = rec.nextSeq++;
    rec.lastSeq = seq;
    rec.chunks.push({ seq, data: bounded.text, bytes: bounded.bytes });
    rec.ringBytes += bounded.bytes;

    while (
      rec.chunks.length > 1 &&
      (rec.chunks.length > MAX_RING_CHUNKS || rec.ringBytes > MAX_RING_BYTES)
    ) {
      const removed = rec.chunks.shift();
      if (removed) rec.ringBytes = Math.max(0, rec.ringBytes - removed.bytes);
    }

    // Push immediately to all attached local WS clients (deduped by per-client lastSentSeq)
    for (const client of [...rec.wsClients]) {
      if (client.closed || client.socket.destroyed) {
        rec.wsClients.delete(client);
        continue;
      }
      if (seq > client.lastSentSeq) {
        client.lastSentSeq = seq;
        this.#sendWsJson(client, { type: "output", seq, data: bounded.text });
      }
    }

    this.#wakePollWaiters(rec);
  }

  #markLocalSessionExited(rec, exitCode) {
    if (!rec || rec.closed) return;
    rec.closed = true;
    rec.closedAtMs = Date.now();
    rec.exitCode = typeof exitCode === "number" && Number.isFinite(exitCode) ? exitCode : null;
    if (rec.idleTimer) {
      clearTimeout(rec.idleTimer);
      rec.idleTimer = null;
    }
    for (const client of [...rec.wsClients]) {
      if (!client.exitSent && !client.closed && !client.socket.destroyed) {
        client.exitSent = true;
        this.#sendWsJson(client, { type: "exit", exit_code: rec.exitCode });
      }
    }
    this.#wakePollWaiters(rec);
    if (!rec.deleted) {
      this.#scheduleRetentionCleanup(rec);
    }
  }

  async #terminateLocalSession(rec, { removeImmediately = false, exitCode = null } = {}) {
    if (!rec) return;
    if (removeImmediately) {
      rec.deleted = true;
      if (rec.retentionTimer) {
        clearTimeout(rec.retentionTimer);
        rec.retentionTimer = null;
      }
      if (this.#sessions.get(rec.sessionId) === rec) {
        this.#sessions.delete(rec.sessionId);
      }
    }
    if (!rec.closed) {
      this.#markLocalSessionExited(rec, exitCode);
    }
    try {
      await rec.pty?.close?.();
    } catch {}
  }

  #collectPollSnapshot(rec, afterSeq) {
    const chunks = [];
    for (const c of rec.chunks) {
      if (c.seq > afterSeq) {
        chunks.push({ seq: c.seq, data: c.data });
      }
    }
    const nextSeq = chunks.length > 0 ? chunks[chunks.length - 1].seq : Math.max(afterSeq, rec.lastSeq);
    return {
      session_id: rec.sessionId,
      chunks,
      next_seq: nextSeq,
      closed: Boolean(rec.closed),
      exit_code: rec.closed ? rec.exitCode : null,
    };
  }

  async handleOpen({ body } = {}) {
    if (this.#closed) {
      return {
        status: 503,
        body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote terminal is shutting down" },
      };
    }
    if (!this.#checkRateLimit("terminal_open", 20, 10_000)) {
      return {
        status: 429,
        body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many terminal open requests" },
      };
    }
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};

    let routing;
    try {
      routing = this.#resolveRouting({
        deviceId: payload.device_id,
        hostId: payload.host_id,
        isProxied: Boolean(payload._proxied),
      });
    } catch (err) {
      return {
        status: 404,
        body: { ok: false, error_code: err?.code || "DEVICE_NOT_FOUND", error_message: err?.message || String(err) },
      };
    }

    if (!routing.local) {
      if (!this.#peerSync?.callPeerRpc) {
        return {
          status: 503,
          body: { ok: false, error_code: "SOURCE_MACHINE_OFFLINE", error_message: "Peer sync is unavailable" },
        };
      }
      const rpcRes = await this.#peerSync.callPeerRpc(routing.peer.machine_id, {
        method: "POST",
        path: "/api/v1/terminal/open",
        body: { ...payload, _proxied: true },
        timeoutMs: 22_000,
      });
      const remoteSid = rpcRes?.body?.data?.session_id;
      if (rpcRes?.status === 200 && rpcRes?.body?.ok && typeof remoteSid === "string" && remoteSid) {
        this.#recordProxiedSession(remoteSid, {
          machineId: routing.peer.machine_id,
          deviceId: rpcRes.body.data.device_id || routing.peer.device_id,
        });
      }
      return rpcRes;
    }

    if (!this.#enabled) {
      return {
        status: 403,
        body: { ok: false, error_code: "TERMINAL_DISABLED", error_message: "Remote terminal is disabled on this host" },
      };
    }
    if (this.activeSessionCount + this.#openingCount >= this.#maxSessions) {
      return {
        status: 429,
        body: {
          ok: false,
          error_code: "TERMINAL_BUSY",
          error_message: `Max concurrent terminal sessions (${this.#maxSessions}) reached`,
        },
      };
    }

    const cols = clampedInt(payload.cols, DEFAULT_COLS, MIN_COLS, MAX_COLS);
    const rows = clampedInt(payload.rows, DEFAULT_ROWS, MIN_ROWS, MAX_ROWS);
    const requestedShell =
      typeof payload.shell === "string" && payload.shell.trim()
        ? payload.shell.trim().toLowerCase()
        : defaultOsShell();
    if (!ALLOWED_SHELLS.has(requestedShell)) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "TERMINAL_INVALID",
          error_message: `Unsupported shell: ${sanitizeShortToken(requestedShell, 32)}`,
        },
      };
    }

    let cwd = null;
    if (typeof payload.cwd === "string" && payload.cwd.trim()) {
      const resolved = path.resolve(payload.cwd.trim());
      let cwdStat;
      try {
        cwdStat = fsSync.statSync(resolved);
      } catch {
        return {
          status: 400,
          body: { ok: false, error_code: "TERMINAL_INVALID", error_message: "Specified cwd does not exist" },
        };
      }
      if (!cwdStat.isDirectory()) {
        return {
          status: 400,
          body: { ok: false, error_code: "TERMINAL_INVALID", error_message: "Specified cwd must be a directory" },
        };
      }
      cwd = resolved;
    }

    const sessionId = `term_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
    const createdAtMs = Date.now();

    const rec = {
      sessionId,
      deviceId: this.#deviceId,
      osShell: requestedShell,
      cols,
      rows,
      createdAtMs,
      closedAtMs: null,
      lastActivityAtMs: createdAtMs,
      pty: null,
      nextSeq: 1,
      lastSeq: 0,
      chunks: [],
      ringBytes: 0,
      pollWaiters: new Set(),
      wsClients: new Set(),
      idleTimer: null,
      retentionTimer: null,
      closed: false,
      deleted: false,
      exitCode: null,
    };

    this.#openingCount += 1;
    try {
      const pty = await this.#sessionSpawner({
        cols,
        rows,
        shell: requestedShell,
        cwd,
        onData: (text) => {
          this.#appendSessionOutput(rec, text);
        },
        onExit: ({ exit_code }) => {
          this.#markLocalSessionExited(rec, exit_code);
        },
      });

      if (this.#closed) {
        await pty.close().catch(() => {});
        return {
          status: 503,
          body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote terminal is shutting down" },
        };
      }

      rec.pty = pty;
      rec.osShell = pty.shell || requestedShell;
      rec.cols = pty.cols ?? cols;
      rec.rows = pty.rows ?? rows;
      this.#sessions.set(sessionId, rec);
      this.#touchSession(rec);

      return {
        status: 200,
        body: {
          ok: true,
          data: {
            session_id: sessionId,
            device_id: this.#deviceId,
            cols: rec.cols,
            rows: rec.rows,
            ws_path: `/ws/terminal?session_id=${encodeURIComponent(sessionId)}&device_id=${encodeURIComponent(this.#deviceId)}`,
            os_shell: rec.osShell,
            created_at_ms: createdAtMs,
          },
        },
      };
    } catch (err) {
      const code = err?.code || "TERMINAL_SPAWN_FAILED";
      const status = code === "TERMINAL_INVALID" ? 400 : 503;
      return {
        status,
        body: {
          ok: false,
          error_code: code,
          error_message: err?.message || "Failed to start ConPTY terminal session",
        },
      };
    } finally {
      this.#openingCount = Math.max(0, this.#openingCount - 1);
    }
  }

  async handleInput({ body } = {}) {
    if (this.#closed) {
      return {
        status: 503,
        body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote terminal is shutting down" },
      };
    }
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    if (!payload) {
      return {
        status: 400,
        body: { ok: false, error_code: "TERMINAL_INVALID", error_message: "JSON object body is required" },
      };
    }
    const sessionId = String(payload.session_id ?? "").trim();
    if (!sessionId) {
      return {
        status: 400,
        body: { ok: false, error_code: "TERMINAL_INVALID", error_message: "session_id is required" },
      };
    }
    if (typeof payload.data !== "string") {
      return {
        status: 400,
        body: { ok: false, error_code: "TERMINAL_INVALID", error_message: "String 'data' field is required" },
      };
    }
    const inputBytes = Buffer.byteLength(payload.data, "utf8");
    if (inputBytes > MAX_INPUT_BYTES) {
      return {
        status: 413,
        body: {
          ok: false,
          error_code: "TERMINAL_INPUT_TOO_LARGE",
          error_message: `Input exceeds ${MAX_INPUT_BYTES} bytes limit`,
        },
      };
    }

    let routing;
    try {
      routing = this.#resolveRouting({
        deviceId: payload.device_id,
        hostId: payload.host_id,
        sessionId,
        isProxied: Boolean(payload._proxied),
      });
    } catch (err) {
      return {
        status: 404,
        body: { ok: false, error_code: err?.code || "DEVICE_NOT_FOUND", error_message: err?.message || String(err) },
      };
    }

    if (!routing.local) {
      if (!this.#peerSync?.callPeerRpc) {
        return {
          status: 503,
          body: { ok: false, error_code: "SOURCE_MACHINE_OFFLINE", error_message: "Peer sync is unavailable" },
        };
      }
      return await this.#peerSync.callPeerRpc(routing.peer.machine_id, {
        method: "POST",
        path: "/api/v1/terminal/input",
        body: { ...payload, device_id: routing.peer.device_id, _proxied: true },
        timeoutMs: 12_000,
      });
    }

    const rec = this.#sessions.get(sessionId);
    if (!rec) {
      return {
        status: 404,
        body: { ok: false, error_code: "SESSION_NOT_FOUND", error_message: `Unknown terminal session: ${sanitizeShortToken(sessionId, 64)}` },
      };
    }
    if (rec.closed) {
      return {
        status: 409,
        body: { ok: false, error_code: "SESSION_CLOSED", error_message: "Terminal session is already closed" },
      };
    }

    this.#touchSession(rec);
    const bytes = inputBytes > 0 ? rec.pty.write(payload.data) : 0;
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          session_id: sessionId,
          bytes,
        },
      },
    };
  }

  async handleResize({ body } = {}) {
    if (this.#closed) {
      return {
        status: 503,
        body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote terminal is shutting down" },
      };
    }
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    if (!payload) {
      return {
        status: 400,
        body: { ok: false, error_code: "TERMINAL_INVALID", error_message: "JSON object body is required" },
      };
    }
    const sessionId = String(payload.session_id ?? "").trim();
    if (!sessionId) {
      return {
        status: 400,
        body: { ok: false, error_code: "TERMINAL_INVALID", error_message: "session_id is required" },
      };
    }

    const cols = clampedInt(payload.cols, DEFAULT_COLS, MIN_COLS, MAX_COLS);
    const rows = clampedInt(payload.rows, DEFAULT_ROWS, MIN_ROWS, MAX_ROWS);

    let routing;
    try {
      routing = this.#resolveRouting({
        deviceId: payload.device_id,
        hostId: payload.host_id,
        sessionId,
        isProxied: Boolean(payload._proxied),
      });
    } catch (err) {
      return {
        status: 404,
        body: { ok: false, error_code: err?.code || "DEVICE_NOT_FOUND", error_message: err?.message || String(err) },
      };
    }

    if (!routing.local) {
      if (!this.#peerSync?.callPeerRpc) {
        return {
          status: 503,
          body: { ok: false, error_code: "SOURCE_MACHINE_OFFLINE", error_message: "Peer sync is unavailable" },
        };
      }
      return await this.#peerSync.callPeerRpc(routing.peer.machine_id, {
        method: "POST",
        path: "/api/v1/terminal/resize",
        body: { ...payload, cols, rows, device_id: routing.peer.device_id, _proxied: true },
        timeoutMs: 12_000,
      });
    }

    const rec = this.#sessions.get(sessionId);
    if (!rec) {
      return {
        status: 404,
        body: { ok: false, error_code: "SESSION_NOT_FOUND", error_message: `Unknown terminal session: ${sanitizeShortToken(sessionId, 64)}` },
      };
    }
    if (rec.closed) {
      return {
        status: 409,
        body: { ok: false, error_code: "SESSION_CLOSED", error_message: "Terminal session is already closed" },
      };
    }

    this.#touchSession(rec);
    const resized = rec.pty.resize(cols, rows);
    rec.cols = resized.cols;
    rec.rows = resized.rows;

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          session_id: sessionId,
          cols: rec.cols,
          rows: rec.rows,
        },
      },
    };
  }

  async handlePoll({ getParam, query } = {}) {
    if (this.#closed) {
      return {
        status: 503,
        body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote terminal is shutting down" },
      };
    }
    const readParam = typeof getParam === "function" ? getParam : makeQueryParamGetter(query);
    const sessionId = String(readParam("session_id") ?? "").trim();
    if (!sessionId) {
      return {
        status: 400,
        body: { ok: false, error_code: "TERMINAL_INVALID", error_message: "session_id query parameter is required" },
      };
    }
    const targetDevice = String(readParam("device_id") ?? "").trim() || String(readParam("host_id") ?? "").trim();
    const directOnly = readParam("direct_only") === "1" || readParam("direct_only") === "true";
    const afterSeq = clampedInt(readParam("after_seq"), 0, 0, Number.MAX_SAFE_INTEGER);
    const waitMs = clampedInt(readParam("wait_ms"), 0, 0, MAX_POLL_WAIT_MS);

    let routing;
    try {
      routing = this.#resolveRouting({
        deviceId: targetDevice,
        sessionId,
        isProxied: directOnly,
      });
    } catch (err) {
      return {
        status: 404,
        body: { ok: false, error_code: err?.code || "DEVICE_NOT_FOUND", error_message: err?.message || String(err) },
      };
    }

    if (!routing.local) {
      if (!this.#peerSync?.callPeerRpc) {
        return {
          status: 503,
          body: { ok: false, error_code: "SOURCE_MACHINE_OFFLINE", error_message: "Peer sync is unavailable" },
        };
      }
      return await this.#peerSync.callPeerRpc(routing.peer.machine_id, {
        method: "GET",
        path: "/api/v1/terminal/poll",
        query: {
          session_id: sessionId,
          device_id: routing.peer.device_id,
          after_seq: String(afterSeq),
          wait_ms: String(waitMs),
          direct_only: "1",
        },
        timeoutMs: waitMs + 8_000,
      });
    }

    const rec = this.#sessions.get(sessionId);
    if (!rec) {
      return {
        status: 404,
        body: { ok: false, error_code: "SESSION_NOT_FOUND", error_message: `Unknown terminal session: ${sanitizeShortToken(sessionId, 64)}` },
      };
    }

    this.#touchSession(rec);

    const immediate = this.#collectPollSnapshot(rec, afterSeq);
    if (immediate.chunks.length > 0 || immediate.closed || waitMs <= 0) {
      return { status: 200, body: { ok: true, data: immediate } };
    }

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rec.pollWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref?.();
      rec.pollWaiters.add(done);
    });

    const latest = this.#collectPollSnapshot(rec, afterSeq);
    return { status: 200, body: { ok: true, data: latest } };
  }

  async handleClose({ body } = {}) {
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    if (!payload) {
      return {
        status: 400,
        body: { ok: false, error_code: "TERMINAL_INVALID", error_message: "JSON object body is required" },
      };
    }
    const sessionId = String(payload.session_id ?? "").trim();
    if (!sessionId) {
      return {
        status: 400,
        body: { ok: false, error_code: "TERMINAL_INVALID", error_message: "session_id is required" },
      };
    }

    let routing;
    try {
      routing = this.#resolveRouting({
        deviceId: payload.device_id,
        hostId: payload.host_id,
        sessionId,
        isProxied: Boolean(payload._proxied),
      });
    } catch (err) {
      return {
        status: 404,
        body: { ok: false, error_code: err?.code || "DEVICE_NOT_FOUND", error_message: err?.message || String(err) },
      };
    }

    if (!routing.local) {
      this.#proxiedSessions.delete(sessionId);
      for (const relay of [...this.#proxiedRelays]) {
        if (relay.sessionId === sessionId) {
          relay.stop({ closeSocket: true, emitExit: true, exitCode: 0 });
        }
      }
      if (!this.#peerSync?.callPeerRpc) {
        return {
          status: 503,
          body: { ok: false, error_code: "SOURCE_MACHINE_OFFLINE", error_message: "Peer sync is unavailable" },
        };
      }
      return await this.#peerSync.callPeerRpc(routing.peer.machine_id, {
        method: "POST",
        path: "/api/v1/terminal/close",
        body: { ...payload, device_id: routing.peer.device_id, _proxied: true },
        timeoutMs: 12_000,
      });
    }

    const rec = this.#sessions.get(sessionId);
    if (!rec) {
      return {
        status: 404,
        body: { ok: false, error_code: "SESSION_NOT_FOUND", error_message: `Unknown terminal session: ${sanitizeShortToken(sessionId, 64)}` },
      };
    }

    await this.#terminateLocalSession(rec, { removeImmediately: true, exitCode: rec.exitCode });
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          session_id: sessionId,
          closed: true,
        },
      },
    };
  }

  /**
   * Convenience wrapper when caller delegates the raw HTTP Upgrade handshake directly.
   * Performs RFC 6455 HTTP 101 Switching Protocols upgrade and hands socket to attachWsClient().
   */
  handleWsUpgrade(req, socket, { sessionId = "", deviceId = "", afterSeq = 0, head = null } = {}) {
    socket.on("error", () => {});
    const upgrade = String(req?.headers?.upgrade ?? "").toLowerCase();
    const wsKey = req?.headers?.["sec-websocket-key"];
    if (upgrade !== "websocket" || typeof wsKey !== "string" || !wsKey) {
      try {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      } catch {}
      socket.destroy();
      return;
    }

    let resolvedSessionId = String(sessionId ?? "").trim();
    let resolvedDeviceId = String(deviceId ?? "").trim();
    let resolvedAfterSeq = afterSeq;
    if ((!resolvedSessionId || !resolvedDeviceId) && req?.url) {
      try {
        const u = new URL(req.url, "http://127.0.0.1");
        if (!resolvedSessionId) resolvedSessionId = String(u.searchParams.get("session_id") ?? "").trim();
        if (!resolvedDeviceId) {
          resolvedDeviceId =
            String(u.searchParams.get("device_id") ?? "").trim() ||
            String(u.searchParams.get("host_id") ?? "").trim();
        }
        if (!resolvedAfterSeq && u.searchParams.has("after_seq")) {
          resolvedAfterSeq = clampedInt(u.searchParams.get("after_seq"), 0, 0, Number.MAX_SAFE_INTEGER);
        }
      } catch {}
    }

    const accept = crypto.createHash("sha1").update(wsKey + WS_MAGIC_GUID).digest("base64");
    try {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
    } catch {
      socket.destroy();
      return;
    }

    this.attachWsClient(socket, {
      sessionId: resolvedSessionId,
      deviceId: resolvedDeviceId,
      afterSeq: resolvedAfterSeq,
      head,
    });
  }

  /**
   * Attaches an already-upgraded WebSocket raw socket to either a local ConPTY session
   * or a transparent cross-machine RPC relay loop for a remote peer session.
   */
  attachWsClient(socket, { sessionId = "", deviceId = "", afterSeq = 0, head = null } = {}) {
    socket.on("error", () => {});
    const sid = String(sessionId ?? "").trim();
    const targetDevice = String(deviceId ?? "").trim();
    const startAfterSeq = clampedInt(afterSeq, 0, 0, Number.MAX_SAFE_INTEGER);

    const safeWriteRaw = (buf) => {
      if (socket.destroyed || !socket.writable) return;
      try { socket.write(buf); } catch {}
    };
    const failAndClose = (code, message) => {
      safeWriteRaw(encodeWsFrame(0x1, JSON.stringify({ type: "error", code, message })));
      safeWriteRaw(encodeWsFrame(0x8, Buffer.alloc(0)));
      try { socket.end(); } catch {}
    };

    if (this.#closed) {
      failAndClose("GATEWAY_CLOSED", "Remote terminal is shutting down");
      return;
    }
    if (!sid) {
      failAndClose("TERMINAL_INVALID", "session_id is required");
      return;
    }

    // 1. Check local session first (when targetDevice is empty or matches local device)
    const localRec =
      (!targetDevice || this.#matchesLocalDevice(targetDevice)) ? this.#sessions.get(sid) ?? null : null;
    if (localRec) {
      this.#attachLocalWs(socket, localRec, { startAfterSeq, head });
      return;
    }

    // 2. Check remote peer session (from #proxiedSessions or explicit non-local deviceId)
    let remoteTarget = null;
    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      const peer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (peer) {
        remoteTarget = { machine_id: peer.machine_id, device_id: peer.device_id || targetDevice };
      }
    } else {
      const proxied = this.#proxiedSessions.get(sid);
      if (proxied) {
        remoteTarget = { machine_id: proxied.machine_id, device_id: proxied.device_id };
      }
    }

    if (remoteTarget && this.#peerSync?.callPeerRpc) {
      this.#attachProxiedWs(socket, sid, remoteTarget, { startAfterSeq, head });
      return;
    }

    failAndClose("SESSION_NOT_FOUND", `Unknown terminal session: ${sanitizeShortToken(sid, 64)}`);
  }

  #bindWsFrameLoop(socket, { head = null, onJsonCommand, onActivity = null, onDisconnect }) {
    const decoderState = { buffer: Buffer.alloc(0) };
    let fragChunks = [];
    let fragOpcode = 0;
    let fragBytes = 0;
    let disconnected = false;

    const cleanup = () => {
      if (disconnected) return;
      disconnected = true;
      socket.off("data", onDataChunk);
      socket.off("close", cleanup);
      socket.off("error", cleanup);
      try { onDisconnect(); } catch {}
    };

    const safeWrite = (buf) => {
      if (disconnected || socket.destroyed || !socket.writable) return;
      try { socket.write(buf); } catch {}
    };

    const onDataChunk = (chunk) => {
      if (disconnected || !chunk || chunk.length === 0) return;
      let frames;
      try {
        frames = decodeWsFrames(decoderState, chunk);
      } catch {
        safeWrite(encodeWsFrame(0x8, Buffer.alloc(0)));
        socket.destroy();
        cleanup();
        return;
      }

      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          safeWrite(encodeWsFrame(0x8, Buffer.alloc(0)));
          try { socket.end(); } catch {}
          cleanup();
          return;
        }
        if (frame.opcode === 0x9) {
          if (typeof onActivity === "function") {
            try { onActivity(); } catch {}
          }
          safeWrite(encodeWsFrame(0xa, frame.payload));
          continue;
        }
        if (frame.opcode === 0xa) {
          if (typeof onActivity === "function") {
            try { onActivity(); } catch {}
          }
          continue;
        }

        let payloadBuf = null;
        if (frame.opcode === 0x1 || frame.opcode === 0x2) {
          if (frame.fin) {
            fragChunks = [];
            fragOpcode = 0;
            fragBytes = 0;
            payloadBuf = frame.opcode === 0x1 ? frame.payload : null;
          } else {
            fragOpcode = frame.opcode;
            fragChunks = [frame.payload];
            fragBytes = frame.payload.length;
          }
        } else if (frame.opcode === 0x0 && fragOpcode !== 0) {
          fragBytes += frame.payload.length;
          if (fragBytes > MAX_INPUT_BYTES * 2) {
            safeWrite(encodeWsFrame(0x8, Buffer.alloc(0)));
            socket.destroy();
            cleanup();
            return;
          }
          fragChunks.push(frame.payload);
          if (frame.fin) {
            payloadBuf = fragOpcode === 0x1 ? Buffer.concat(fragChunks, fragBytes) : null;
            fragChunks = [];
            fragOpcode = 0;
            fragBytes = 0;
          }
        }

        if (payloadBuf) {
          let cmd;
          try {
            cmd = JSON.parse(payloadBuf.toString("utf8"));
          } catch {
            continue;
          }
          if (cmd && typeof cmd === "object") {
            try {
              onJsonCommand(cmd);
            } catch {}
          }
        }
      }
    };

    socket.once("close", cleanup);
    socket.once("error", cleanup);
    socket.on("data", onDataChunk);
    if (head && head.length > 0) {
      onDataChunk(head);
    }

    return cleanup;
  }

  #attachLocalWs(socket, rec, { startAfterSeq = 0, head = null } = {}) {
    const client = {
      socket,
      sessionId: rec.sessionId,
      lastSentSeq: startAfterSeq,
      exitSent: false,
      closed: false,
    };

    this.#wsClients.add(client);
    rec.wsClients.add(client);
    this.#touchSession(rec);

    // 1. Replay buffered chunks with seq > startAfterSeq
    for (const c of rec.chunks) {
      if (c.seq > client.lastSentSeq) {
        client.lastSentSeq = c.seq;
        this.#sendWsJson(client, { type: "output", seq: c.seq, data: c.data });
      }
    }

    // 2. If session already exited, notify immediately
    if (rec.closed && !client.exitSent) {
      client.exitSent = true;
      this.#sendWsJson(client, { type: "exit", exit_code: rec.exitCode });
    }

    this.#bindWsFrameLoop(socket, {
      head,
      onActivity: () => this.#touchSession(rec),
      onJsonCommand: (cmd) => {
        this.#touchSession(rec);
        if (cmd.type === "ping") {
          this.#sendWsJson(client, { type: "pong", ts_ms: Date.now() });
          return;
        }
        if (cmd.type === "input") {
          if (rec.closed) return;
          const data = typeof cmd.data === "string" ? cmd.data : "";
          if (!data) return;
          if (Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
            this.#sendWsJson(client, {
              type: "error",
              code: "TERMINAL_INPUT_TOO_LARGE",
              message: `Input exceeds ${MAX_INPUT_BYTES} bytes limit`,
            });
            return;
          }
          rec.pty.write(data);
          return;
        }
        if (cmd.type === "resize") {
          if (rec.closed) return;
          const cols = clampedInt(cmd.cols, rec.cols, MIN_COLS, MAX_COLS);
          const rows = clampedInt(cmd.rows, rec.rows, MIN_ROWS, MAX_ROWS);
          const resized = rec.pty.resize(cols, rows);
          rec.cols = resized.cols;
          rec.rows = resized.rows;
          return;
        }
        if (cmd.type === "close") {
          void this.#terminateLocalSession(rec, { removeImmediately: true, exitCode: rec.exitCode });
        }
      },
      onDisconnect: () => {
        client.closed = true;
        rec.wsClients.delete(client);
        this.#wsClients.delete(client);
      },
    });
  }

  #attachProxiedWs(socket, sessionId, remoteTarget, { startAfterSeq = 0, head = null } = {}) {
    const client = {
      socket,
      sessionId,
      lastSentSeq: startAfterSeq,
      exitSent: false,
      closed: false,
    };

    let stopped = false;
    let closeRpcSent = false;
    let sleepTimer = null;
    let sleepWake = null;
    let txInFlight = false;
    let cleanupFrameLoop = null;
    const txQueue = [];

    const stopRelay = ({ closeSocket = true, emitExit = false, exitCode = null } = {}) => {
      if (stopped) return;
      stopped = true;

      if (emitExit && !client.exitSent && !client.closed && !socket.destroyed && socket.writable) {
        client.exitSent = true;
        this.#sendWsJson(client, {
          type: "exit",
          exit_code: typeof exitCode === "number" && Number.isFinite(exitCode) ? exitCode : null,
          reason: "closed",
        });
      }

      client.closed = true;
      txQueue.length = 0;
      if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
      }
      if (sleepWake) {
        const w = sleepWake;
        sleepWake = null;
        try { w(); } catch {}
      }
      this.#proxiedRelays.delete(relayHandle);
      this.#wsClients.delete(client);

      if (typeof cleanupFrameLoop === "function") {
        const fn = cleanupFrameLoop;
        cleanupFrameLoop = null;
        try { fn(); } catch {}
      }

      if (closeSocket && !socket.destroyed) {
        if (socket.writable) {
          try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
        }
        try { socket.end(); } catch {}
        const destroyTimer = setTimeout(() => {
          if (!socket.destroyed) {
            try { socket.destroy(); } catch {}
          }
        }, 200);
        destroyTimer.unref?.();
      }
    };

    const relayHandle = { sessionId, stop: stopRelay, socket };
    this.#wsClients.add(client);
    this.#proxiedRelays.add(relayHandle);

    const sleepCancelable = (ms) =>
      new Promise((resolve) => {
        if (stopped || this.#closed) {
          resolve();
          return;
        }
        sleepWake = resolve;
        sleepTimer = setTimeout(() => {
          sleepTimer = null;
          sleepWake = null;
          resolve();
        }, ms);
        sleepTimer.unref?.();
      });

    // Ordered uplink RPC pump with coalescing for consecutive input chunks
    const pumpUplink = async () => {
      if (txInFlight) return;
      txInFlight = true;
      try {
        while (!stopped && !this.#closed && txQueue.length > 0) {
          const item = txQueue.shift();
          if (!item) continue;
          if (item.kind === "input") {
            let combined = item.data;
            let combinedBytes = Buffer.byteLength(combined, "utf8");
            while (txQueue.length > 0 && txQueue[0].kind === "input") {
              const nextBytes = Buffer.byteLength(txQueue[0].data, "utf8");
              if (combinedBytes + nextBytes > MAX_INPUT_BYTES) break;
              combined += txQueue.shift().data;
              combinedBytes += nextBytes;
            }
            await this.#peerSync
              .callPeerRpc(remoteTarget.machine_id, {
                method: "POST",
                path: "/api/v1/terminal/input",
                body: {
                  session_id: sessionId,
                  device_id: remoteTarget.device_id,
                  data: combined,
                  _proxied: true,
                },
                timeoutMs: 12_000,
              })
              .catch(() => {});
          } else if (item.kind === "resize") {
            let cols = item.cols;
            let rows = item.rows;
            while (txQueue.length > 0 && txQueue[0].kind === "resize") {
              const newer = txQueue.shift();
              cols = newer.cols;
              rows = newer.rows;
            }
            await this.#peerSync
              .callPeerRpc(remoteTarget.machine_id, {
                method: "POST",
                path: "/api/v1/terminal/resize",
                body: {
                  session_id: sessionId,
                  device_id: remoteTarget.device_id,
                  cols,
                  rows,
                  _proxied: true,
                },
                timeoutMs: 12_000,
              })
              .catch(() => {});
          }
        }
      } finally {
        txInFlight = false;
        if (!stopped && !this.#closed && txQueue.length > 0) {
          void pumpUplink();
        }
      }
    };

    cleanupFrameLoop = this.#bindWsFrameLoop(socket, {
      head,
      onActivity: null,
      onJsonCommand: (cmd) => {
        if (stopped || this.#closed) return;
        if (cmd.type === "ping") {
          this.#sendWsJson(client, { type: "pong", ts_ms: Date.now() });
          return;
        }
        if (cmd.type === "input") {
          const data = typeof cmd.data === "string" ? cmd.data : "";
          if (!data) return;
          if (Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
            this.#sendWsJson(client, {
              type: "error",
              code: "TERMINAL_INPUT_TOO_LARGE",
              message: `Input exceeds ${MAX_INPUT_BYTES} bytes limit`,
            });
            return;
          }
          if (txQueue.length < 128) {
            txQueue.push({ kind: "input", data });
            void pumpUplink();
          }
          return;
        }
        if (cmd.type === "resize") {
          const cols = clampedInt(cmd.cols, DEFAULT_COLS, MIN_COLS, MAX_COLS);
          const rows = clampedInt(cmd.rows, DEFAULT_ROWS, MIN_ROWS, MAX_ROWS);
          if (txQueue.length < 128) {
            txQueue.push({ kind: "resize", cols, rows });
            void pumpUplink();
          }
          return;
        }
        if (cmd.type === "close") {
          if (closeRpcSent) return;
          closeRpcSent = true;
          this.#proxiedSessions.delete(sessionId);
          txQueue.length = 0;
          // Dispatch remote close RPC independently so disconnect cleanup never drops it
          void Promise.resolve(
            this.#peerSync?.callPeerRpc?.(remoteTarget.machine_id, {
              method: "POST",
              path: "/api/v1/terminal/close",
              body: {
                session_id: sessionId,
                device_id: remoteTarget.device_id,
                _proxied: true,
              },
              timeoutMs: 12_000,
            })
          )
            .catch(() => {})
            .finally(() => {
              stopRelay({ closeSocket: true, emitExit: true, exitCode: 0 });
            });
        }
      },
      onDisconnect: () => stopRelay({ closeSocket: false }),
    });

    // Concurrent downlink long-poll relay loop
    void (async () => {
      let cursor = startAfterSeq;
      let consecutiveErrors = 0;
      const POLL_WAIT_MS = 6_000;

      while (!stopped && !this.#closed && !socket.destroyed && socket.writable) {
        try {
          const res = await this.#peerSync.callPeerRpc(remoteTarget.machine_id, {
            method: "GET",
            path: "/api/v1/terminal/poll",
            query: {
              session_id: sessionId,
              device_id: remoteTarget.device_id,
              after_seq: String(cursor),
              wait_ms: String(POLL_WAIT_MS),
              direct_only: "1",
            },
            timeoutMs: POLL_WAIT_MS + 8_000,
          });

          if (stopped || this.#closed || socket.destroyed) break;

          if (res?.status === 200 && res?.body?.ok && res?.body?.data) {
            consecutiveErrors = 0;
            const data = res.body.data;
            const chunks = Array.isArray(data.chunks) ? data.chunks : [];
            for (const c of chunks) {
              const seq = Number(c?.seq ?? 0);
              if (Number.isFinite(seq) && seq > cursor && typeof c?.data === "string") {
                cursor = seq;
                client.lastSentSeq = seq;
                if (!this.#sendWsJson(client, { type: "output", seq, data: c.data })) {
                  stopRelay();
                  return;
                }
              }
            }
            const nextSeq = Number(data.next_seq ?? 0);
            if (Number.isFinite(nextSeq) && nextSeq > cursor) {
              cursor = nextSeq;
            }
            if (data.closed === true) {
              if (!client.exitSent) {
                client.exitSent = true;
                this.#sendWsJson(client, {
                  type: "exit",
                  exit_code: typeof data.exit_code === "number" ? data.exit_code : null,
                });
              }
              this.#proxiedSessions.delete(sessionId);
              break;
            }
            continue;
          }

          if (res?.status === 404) {
            this.#proxiedSessions.delete(sessionId);
            if (!client.exitSent) {
              client.exitSent = true;
              this.#sendWsJson(client, { type: "exit", exit_code: null });
            }
            break;
          }

          consecutiveErrors += 1;
          if (consecutiveErrors >= 5) {
            this.#sendWsJson(client, {
              type: "error",
              code: res?.body?.error_code || "REMOTE_PROXY_FAILED",
              message: res?.body?.error_message || "Remote terminal poll failed",
            });
            break;
          }
          await sleepCancelable(Math.min(2_000, 300 * consecutiveErrors));
        } catch (err) {
          if (stopped || this.#closed || socket.destroyed) break;
          consecutiveErrors += 1;
          if (consecutiveErrors >= 5) {
            this.#sendWsJson(client, {
              type: "error",
              code: err?.code || "REMOTE_PROXY_FAILED",
              message: err?.message || "Remote terminal relay disconnected",
            });
            break;
          }
          await sleepCancelable(Math.min(2_000, 400 * consecutiveErrors));
        }
      }

      stopRelay();
    })();
  }

  async close() {
    this.#closed = true;
    process.off("exit", this.#onProcessExitBound);

    for (const relay of [...this.#proxiedRelays]) {
      try { relay.stop(); } catch {}
    }
    this.#proxiedRelays.clear();

    for (const client of [...this.#wsClients]) {
      client.closed = true;
      this.#wsClients.delete(client);
      if (!client.socket.destroyed) {
        try { client.socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
        try { client.socket.destroy(); } catch {}
      }
    }

    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    this.#proxiedSessions.clear();
    this.#rateBuckets.clear();

    await Promise.allSettled(
      sessions.map(async (rec) => {
        rec.deleted = true;
        if (rec.idleTimer) {
          clearTimeout(rec.idleTimer);
          rec.idleTimer = null;
        }
        if (rec.retentionTimer) {
          clearTimeout(rec.retentionTimer);
          rec.retentionTimer = null;
        }
        if (!rec.closed) {
          rec.closed = true;
        }
        this.#wakePollWaiters(rec);
        try {
          await rec.pty?.close?.();
        } catch {}
      })
    );
  }
}
