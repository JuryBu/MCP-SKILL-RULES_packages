import { execFile, spawn } from "node:child_process";
import readline from "node:readline";
import { promisify } from "node:util";
import { createRelayError } from "../protocol.mjs";

const execFileAsync = promisify(execFile);

const WDA_EXCLUDEFROMCAPTURE = 0x00000011; // 17
const DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_VIRTUAL = 17;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_MS = 1_500;
const DEFAULT_WATCHDOG_TIMEOUT_MS = 5_000;
const STOP_GRACE_MS = 400;

const SUDOVDA_KEYWORDS = ["sudomaker", "sudovda", "smkd1ce", "display#smk"];
const WINDOWS_DPI_SCALE_STEPS = [100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500];
const VIRTUAL_DISPLAY_KEYWORDS = [
  "virtual display",
  "iddsample",
  "gameviewer",
  "todesk",
  "parsec",
  "indirect display",
];

function delay(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function clampInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === "" || typeof raw === "boolean") {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function makeErrorResult(code, message) {
  const err = createRelayError(code, message);
  return {
    ok: false,
    error_code: err.code,
    error_message: err.message,
  };
}

export function classifyWin32Display({
  friendly_name = "",
  adapter_name = "",
  device_path = "",
  adapter_path = "",
  monitor_id = "",
  output_technology = 0,
}) {
  // When Win32 CCD provides a target-specific device_path (e.g. \\?\DISPLAY#LEN8A92#... vs \\?\DISPLAY#SMKD1CE#...),
  // classify strictly from target-scoped CCD fields so GDI EnumDisplayDevices(gdiName, 0) monitor_id never bleeds
  // across cloned monitors sharing \\.\DISPLAY1 in Windows 10 Clone mode.
  const hasCcdTargetPath = typeof device_path === "string" && device_path.trim().length > 0;
  const hasCcdAdapterPath = typeof adapter_path === "string" && adapter_path.trim().length > 0;
  const fields = hasCcdTargetPath
    ? [friendly_name, device_path, adapter_path, ...(hasCcdAdapterPath ? [] : [adapter_name])]
    : [friendly_name, adapter_name, device_path, adapter_path, monitor_id];
  const haystack = fields.map((v) => String(v ?? "").toLowerCase()).join(" ");
  const is_sudovda = SUDOVDA_KEYWORDS.some((kw) => haystack.includes(kw));
  const is_virtual =
    is_sudovda ||
    Number(output_technology) === DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_VIRTUAL ||
    VIRTUAL_DISPLAY_KEYWORDS.some((kw) => haystack.includes(kw));
  return { is_virtual, is_sudovda };
}

function classifyDisplay(fields) {
  return classifyWin32Display(fields);
}

/**
 * Normalizes a Windows DPI scale percentage (100..500) to the nearest standard Windows step.
 * Returns 0 for invalid or out-of-range values.
 */
export function normalizeWin32DpiPercent(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 100 || n > 500) return 0;
  let best = WINDOWS_DPI_SCALE_STEPS[0];
  let bestDiff = Math.abs(n - best);
  for (const step of WINDOWS_DPI_SCALE_STEPS) {
    const diff = Math.abs(n - step);
    if (diff < bestDiff) {
      best = step;
      bestDiff = diff;
    }
  }
  return best;
}

const PRIVACY_CURTAIN_CS = String.raw`
using System;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public sealed class CatLinkPrivacyCurtainForm : Form
{
    private const int WS_POPUP = unchecked((int)0x80000000);
    private const int WS_VISIBLE = 0x10000000;

    private const int WS_EX_TOPMOST = 0x00000008;
    private const int WS_EX_TRANSPARENT = 0x00000020;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WS_EX_LAYERED = 0x00080000;
    private const int WS_EX_NOACTIVATE = 0x08000000;

    private const uint LWA_ALPHA = 0x00000002;
    private const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;

    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;

    private const int WM_MOUSEACTIVATE = 0x0021;
    private const int MA_NOACTIVATE = 3;
    private const int WM_DISPLAYCHANGE = 0x007E;
    private const int WM_HOTKEY = 0x0312;

    private const int HOTKEY_ID = 1;
    private const uint MOD_ALT = 0x0001;
    private const uint MOD_CONTROL = 0x0002;
    private const uint MOD_SHIFT = 0x0004;
    private const uint VK_END = 0x23;
    private const uint VK_F12 = 0x7B;

    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint STILL_ACTIVE = 259;

    [DllImport("kernel32.dll")]
    private static extern ulong GetTickCount64();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetWindowDisplayAffinity(IntPtr hWnd, out uint pdwAffinity);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    private readonly object stdoutLock = new object();
    private readonly int parentPid;
    private readonly DateTime? parentStartTime;
    private readonly long watchdogTimeoutMs;
    private long lastPingTicks;
    private int closeRequested;
    private volatile bool pendingClose;
    private bool hotKeyRegistered;
    private string hotKeyCombo = "none";
    private static string dpiAwarenessMode = "unaware";
    private System.Windows.Forms.Timer watchdogTimer;
    private Thread stdinThread;

    public int ExitCode { get; private set; }

    public static void EnablePerMonitorDpi()
    {
        try
        {
            if (SetProcessDpiAwarenessContext(new IntPtr(-4)))
            {
                dpiAwarenessMode = "per_monitor_v2";
                return;
            }
        }
        catch
        {
        }
        try
        {
            if (SetProcessDPIAware())
            {
                dpiAwarenessMode = "system";
            }
        }
        catch
        {
        }
    }

    private static long NowMs()
    {
        return unchecked((long)GetTickCount64());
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

    private static Rectangle QueryVirtualBounds()
    {
        int x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int w = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        int h = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if (w <= 0 || h <= 0)
        {
            Rectangle fallback = SystemInformation.VirtualScreen;
            if (fallback.Width > 0 && fallback.Height > 0)
            {
                return fallback;
            }
            return Screen.PrimaryScreen != null ? Screen.PrimaryScreen.Bounds : new Rectangle(0, 0, 1920, 1080);
        }
        return new Rectangle(x, y, w, h);
    }

    public CatLinkPrivacyCurtainForm(int parentPid, long watchdogTimeoutMs)
    {
        this.parentPid = parentPid;
        this.parentStartTime = TryGetProcessStartTime(parentPid);
        this.watchdogTimeoutMs = watchdogTimeoutMs > 0 ? watchdogTimeoutMs : 5000;
        this.lastPingTicks = NowMs();
        this.ExitCode = 0;

        this.FormBorderStyle = FormBorderStyle.None;
        this.ShowInTaskbar = false;
        this.StartPosition = FormStartPosition.Manual;
        this.BackColor = Color.Black;
        this.TopMost = true;
        this.AutoScaleMode = AutoScaleMode.None;
        this.Bounds = QueryVirtualBounds();

        this.watchdogTimer = new System.Windows.Forms.Timer();
        this.watchdogTimer.Interval = 1000;
        this.watchdogTimer.Tick += OnWatchdogTick;

        this.stdinThread = new Thread(StdinLoop);
        this.stdinThread.IsBackground = true;
        this.stdinThread.Start();
    }

    protected override bool ShowWithoutActivation
    {
        get { return true; }
    }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.Style = WS_POPUP | WS_VISIBLE;
            cp.ExStyle = WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_NOACTIVATE;
            return cp;
        }
    }

    protected override void OnPaintBackground(PaintEventArgs e)
    {
        e.Graphics.FillRectangle(Brushes.Black, this.ClientRectangle);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        // Keep fully transparent until WDA_EXCLUDEFROMCAPTURE is verified so a failed host never flashes black.
        SetLayeredWindowAttributes(this.Handle, 0, 0, LWA_ALPHA);
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);

        if (this.pendingClose)
        {
            this.Close();
            return;
        }

        if (!IsParentAlive())
        {
            EmitJson("{\"event\":\"parent_exited\"}");
            this.Close();
            return;
        }

        uint actualAffinity = 0;
        bool setOk = SetWindowDisplayAffinity(this.Handle, WDA_EXCLUDEFROMCAPTURE);
        bool getOk = setOk && GetWindowDisplayAffinity(this.Handle, out actualAffinity);
        if (!setOk || !getOk || actualAffinity != WDA_EXCLUDEFROMCAPTURE)
        {
            EmitJson("{\"event\":\"error\",\"code\":\"PRIVACY_CURTAIN_UNSUPPORTED\",\"message\":\"SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) failed\"}");
            this.ExitCode = 2;
            this.Close();
            return;
        }

        if (RegisterHotKey(this.Handle, HOTKEY_ID, MOD_CONTROL | MOD_ALT | MOD_SHIFT, VK_END))
        {
            this.hotKeyRegistered = true;
            this.hotKeyCombo = "Ctrl+Alt+Shift+End";
        }
        else if (RegisterHotKey(this.Handle, HOTKEY_ID, MOD_CONTROL | MOD_ALT | MOD_SHIFT, VK_F12))
        {
            this.hotKeyRegistered = true;
            this.hotKeyCombo = "Ctrl+Alt+Shift+F12";
        }
        else
        {
            this.hotKeyRegistered = false;
            this.hotKeyCombo = "none";
        }

        if (this.pendingClose)
        {
            this.Close();
            return;
        }

        Rectangle bounds = QueryVirtualBounds();
        SetLayeredWindowAttributes(this.Handle, 0, 255, LWA_ALPHA);
        SetWindowPos(this.Handle, HWND_TOPMOST, bounds.X, bounds.Y, bounds.Width, bounds.Height, SWP_NOACTIVATE | SWP_SHOWWINDOW);

        Interlocked.Exchange(ref this.lastPingTicks, NowMs());
        this.watchdogTimer.Start();

        EmitJson(string.Format(
            CultureInfo.InvariantCulture,
            "{{\"event\":\"ready\",\"affinity\":{0},\"hotkey_registered\":{1},\"hotkey_combo\":\"{2}\",\"dpi_awareness\":\"{3}\",\"bounds\":{{\"x\":{4},\"y\":{5},\"w\":{6},\"h\":{7}}}}}",
            actualAffinity,
            this.hotKeyRegistered ? "true" : "false",
            this.hotKeyCombo,
            dpiAwarenessMode,
            bounds.X,
            bounds.Y,
            bounds.Width,
            bounds.Height
        ));
    }

    private void SyncBoundsOnDisplayChange()
    {
        if (!this.IsHandleCreated || this.IsDisposed) return;
        Rectangle bounds = QueryVirtualBounds();
        SetWindowPos(this.Handle, HWND_TOPMOST, bounds.X, bounds.Y, bounds.Width, bounds.Height, SWP_NOACTIVATE | SWP_SHOWWINDOW);
        EmitJson(string.Format(
            CultureInfo.InvariantCulture,
            "{{\"event\":\"display_change\",\"bounds\":{{\"x\":{0},\"y\":{1},\"w\":{2},\"h\":{3}}}}}",
            bounds.X,
            bounds.Y,
            bounds.Width,
            bounds.Height
        ));
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_MOUSEACTIVATE)
        {
            m.Result = new IntPtr(MA_NOACTIVATE);
            return;
        }
        if (m.Msg == WM_DISPLAYCHANGE)
        {
            try
            {
                SyncBoundsOnDisplayChange();
            }
            catch
            {
            }
        }
        else if (m.Msg == WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID)
        {
            EmitJson("{\"event\":\"escaped_by_hotkey\"}");
            RequestClose();
            return;
        }
        base.WndProc(ref m);
    }

    private bool IsParentAlive()
    {
        if (this.parentPid <= 0) return true;
        IntPtr hProc = IntPtr.Zero;
        try
        {
            hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, this.parentPid);
            if (hProc == IntPtr.Zero)
            {
                return false;
            }
            uint exitCode = 0;
            if (!GetExitCodeProcess(hProc, out exitCode) || exitCode != STILL_ACTIVE)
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
            if (hProc != IntPtr.Zero)
            {
                try { CloseHandle(hProc); } catch {}
            }
        }
        if (this.parentStartTime.HasValue)
        {
            try
            {
                using (Process p = Process.GetProcessById(this.parentPid))
                {
                    if (p.HasExited) return false;
                    if (p.StartTime != this.parentStartTime.Value)
                    {
                        return false;
                    }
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

    private void OnWatchdogTick(object sender, EventArgs e)
    {
        if (this.pendingClose)
        {
            this.Close();
            return;
        }
        if (!IsParentAlive())
        {
            EmitJson("{\"event\":\"parent_exited\"}");
            RequestClose();
            return;
        }
        long elapsed = NowMs() - Interlocked.Read(ref this.lastPingTicks);
        if (elapsed > this.watchdogTimeoutMs)
        {
            EmitJson("{\"event\":\"watchdog_timeout\"}");
            RequestClose();
            return;
        }
        if (this.IsHandleCreated && !this.IsDisposed)
        {
            SetWindowPos(this.Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
    }

    private void StdinLoop()
    {
        try
        {
            while (true)
            {
                string line = Console.In.ReadLine();
                if (line == null)
                {
                    RequestClose();
                    return;
                }
                string cmd = line.Trim();
                if (string.Equals(cmd, "ping", StringComparison.OrdinalIgnoreCase))
                {
                    Interlocked.Exchange(ref this.lastPingTicks, NowMs());
                }
                else if (string.Equals(cmd, "quit", StringComparison.OrdinalIgnoreCase))
                {
                    RequestClose();
                    return;
                }
            }
        }
        catch
        {
            RequestClose();
        }
    }

    private void RequestClose()
    {
        this.pendingClose = true;
        if (Interlocked.Exchange(ref this.closeRequested, 1) != 0)
        {
            return;
        }
        try
        {
            if (this.IsHandleCreated && !this.IsDisposed)
            {
                this.BeginInvoke((MethodInvoker)delegate
                {
                    if (!this.IsDisposed)
                    {
                        this.Close();
                    }
                });
            }
        }
        catch
        {
        }
    }

    private void EmitJson(string jsonLine)
    {
        lock (this.stdoutLock)
        {
            try
            {
                Console.Out.WriteLine(jsonLine);
                Console.Out.Flush();
            }
            catch
            {
            }
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        CleanupResources();
        base.OnFormClosing(e);
    }

    private void CleanupResources()
    {
        if (this.watchdogTimer != null)
        {
            try
            {
                this.watchdogTimer.Stop();
                this.watchdogTimer.Dispose();
            }
            catch
            {
            }
            this.watchdogTimer = null;
        }
        if (this.hotKeyRegistered && this.IsHandleCreated)
        {
            try
            {
                UnregisterHotKey(this.Handle, HOTKEY_ID);
            }
            catch
            {
            }
            this.hotKeyRegistered = false;
        }
    }

    public static int RunHost(int parentPid, long watchdogTimeoutMs)
    {
        EnablePerMonitorDpi();
        Application.SetCompatibleTextRenderingDefault(false);
        using (CatLinkPrivacyCurtainForm form = new CatLinkPrivacyCurtainForm(parentPid, watchdogTimeoutMs))
        {
            Application.Run(form);
            return form.ExitCode;
        }
    }
}
`;

const DISPLAY_TOPOLOGY_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public sealed class CatLinkDisplayInfo
{
    public string device_name;
    public string friendly_name;
    public string adapter_name;
    public string device_path;
    public string adapter_path;
    public string monitor_id;
    public uint output_technology;
    public bool primary;
    public int width;
    public int height;
    public int dpi_scale_percent;
}

public static class CatLinkDisplayTopologyProbe
{
    private const uint QDC_ONLY_ACTIVE_PATHS = 0x00000002;
    private const uint QDC_VIRTUAL_MODE_AWARE = 0x00000010;
    private const uint DISPLAYCONFIG_PATH_SUPPORT_VIRTUAL_MODE = 0x00000008;
    private const int DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME = 1;
    private const int DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME = 2;
    private const int DISPLAYCONFIG_DEVICE_INFO_GET_ADAPTER_NAME = 4;
    private const int DISPLAYCONFIG_DEVICE_INFO_GET_DPI_SCALE = -3;
    private static readonly int[] DPI_SCALE_VALS = new int[] { 100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500 };
    private const uint DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE = 1;
    private const uint DISPLAY_DEVICE_PRIMARY_DEVICE = 0x00000004;
    private const int ERROR_SUCCESS = 0;
    private const int ERROR_INSUFFICIENT_BUFFER = 122;

    [StructLayout(LayoutKind.Sequential)]
    private struct LUID
    {
        public uint LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_RATIONAL
    {
        public uint Numerator;
        public uint Denominator;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_PATH_SOURCE_INFO
    {
        public LUID adapterId;
        public uint id;
        public uint modeInfoIdx;
        public uint statusFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_PATH_TARGET_INFO
    {
        public LUID adapterId;
        public uint id;
        public uint modeInfoIdx;
        public uint outputTechnology;
        public uint rotation;
        public uint scaling;
        public DISPLAYCONFIG_RATIONAL refreshRate;
        public uint scanLineOrdering;
        [MarshalAs(UnmanagedType.Bool)]
        public bool targetAvailable;
        public uint statusFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_PATH_INFO
    {
        public DISPLAYCONFIG_PATH_SOURCE_INFO sourceInfo;
        public DISPLAYCONFIG_PATH_TARGET_INFO targetInfo;
        public uint flags;
    }

    [StructLayout(LayoutKind.Explicit, Size = 64)]
    private struct DISPLAYCONFIG_MODE_INFO
    {
        [FieldOffset(0)] public uint infoType;
        [FieldOffset(4)] public uint id;
        [FieldOffset(8)] public LUID adapterId;
        [FieldOffset(16)] public uint sourceWidth;
        [FieldOffset(20)] public uint sourceHeight;
        [FieldOffset(24)] public uint sourcePixelFormat;
        [FieldOffset(28)] public int sourcePosX;
        [FieldOffset(32)] public int sourcePosY;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_DEVICE_INFO_HEADER
    {
        public int type;
        public uint size;
        public LUID adapterId;
        public uint id;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DISPLAYCONFIG_SOURCE_DEVICE_NAME
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string viewGdiDeviceName;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DISPLAYCONFIG_TARGET_DEVICE_NAME
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        public uint flags;
        public uint outputTechnology;
        public ushort edidManufactureId;
        public ushort edidProductCodeId;
        public uint connectorInstance;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
        public string monitorFriendlyDeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string monitorDevicePath;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DISPLAYCONFIG_ADAPTER_NAME
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string adapterDevicePath;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_SOURCE_DPI_SCALE_GET
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        public int minScaleRel;
        public int curScaleRel;
        public int maxScaleRel;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DISPLAY_DEVICE
    {
        public uint cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string DeviceString;
        public uint StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string DeviceKey;
    }

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern int GetDisplayConfigBufferSizes(
        uint flags,
        out uint numPathArrayElements,
        out uint numModeInfoArrayElements
    );

    [DllImport("user32.dll")]
    private static extern int QueryDisplayConfig(
        uint flags,
        ref uint numPathArrayElements,
        [Out] DISPLAYCONFIG_PATH_INFO[] pathArray,
        ref uint numModeInfoArrayElements,
        [Out] DISPLAYCONFIG_MODE_INFO[] modeInfoArray,
        IntPtr currentTopologyId
    );

    [DllImport("user32.dll")]
    private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_SOURCE_DEVICE_NAME requestPacket);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_TARGET_DEVICE_NAME requestPacket);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_ADAPTER_NAME requestPacket);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_SOURCE_DPI_SCALE_GET requestPacket);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool EnumDisplayDevices(
        string lpDevice,
        uint iDevNum,
        ref DISPLAY_DEVICE lpDisplayDevice,
        uint dwFlags
    );

    private static void EnablePerMonitorDpi()
    {
        try
        {
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        }
        catch
        {
        }
        try
        {
            SetProcessDPIAware();
        }
        catch
        {
        }
    }

    private static string GetSourceName(LUID adapterId, uint sourceId)
    {
        DISPLAYCONFIG_SOURCE_DEVICE_NAME req = new DISPLAYCONFIG_SOURCE_DEVICE_NAME();
        req.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
        req.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_SOURCE_DEVICE_NAME));
        req.header.adapterId = adapterId;
        req.header.id = sourceId;
        int ret = DisplayConfigGetDeviceInfo(ref req);
        return ret == ERROR_SUCCESS ? (req.viewGdiDeviceName ?? "") : "";
    }

    private static void GetTargetInfo(LUID adapterId, uint targetId, out string friendlyName, out string devicePath, out uint outputTechnology)
    {
        friendlyName = "";
        devicePath = "";
        outputTechnology = 0;
        DISPLAYCONFIG_TARGET_DEVICE_NAME req = new DISPLAYCONFIG_TARGET_DEVICE_NAME();
        req.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
        req.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_TARGET_DEVICE_NAME));
        req.header.adapterId = adapterId;
        req.header.id = targetId;
        int ret = DisplayConfigGetDeviceInfo(ref req);
        if (ret == ERROR_SUCCESS)
        {
            friendlyName = req.monitorFriendlyDeviceName ?? "";
            devicePath = req.monitorDevicePath ?? "";
            outputTechnology = req.outputTechnology;
        }
    }

    private static string GetAdapterPath(LUID adapterId)
    {
        DISPLAYCONFIG_ADAPTER_NAME req = new DISPLAYCONFIG_ADAPTER_NAME();
        req.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_ADAPTER_NAME;
        req.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_ADAPTER_NAME));
        req.header.adapterId = adapterId;
        req.header.id = 0;
        int ret = DisplayConfigGetDeviceInfo(ref req);
        return ret == ERROR_SUCCESS ? (req.adapterDevicePath ?? "") : "";
    }

    private static int GetSourceDpiPercent(LUID adapterId, uint sourceId)
    {
        DISPLAYCONFIG_SOURCE_DPI_SCALE_GET req = new DISPLAYCONFIG_SOURCE_DPI_SCALE_GET();
        req.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_DPI_SCALE;
        req.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_SOURCE_DPI_SCALE_GET));
        req.header.adapterId = adapterId;
        req.header.id = sourceId;
        int ret = DisplayConfigGetDeviceInfo(ref req);
        if (ret != ERROR_SUCCESS) return 0;
        int idx = Math.Abs(req.minScaleRel) + req.curScaleRel;
        return (idx >= 0 && idx < DPI_SCALE_VALS.Length) ? DPI_SCALE_VALS[idx] : 0;
    }

    public static CatLinkDisplayInfo[] QueryActiveDisplays()
    {
        EnablePerMonitorDpi();

        Dictionary<string, Screen> screenByDevice = new Dictionary<string, Screen>(StringComparer.OrdinalIgnoreCase);
        try
        {
            foreach (Screen s in Screen.AllScreens)
            {
                if (s != null && !string.IsNullOrEmpty(s.DeviceName))
                {
                    screenByDevice[s.DeviceName] = s;
                }
            }
        }
        catch
        {
        }

        Dictionary<string, DISPLAY_DEVICE> gdiAdapterByDevice = new Dictionary<string, DISPLAY_DEVICE>(StringComparer.OrdinalIgnoreCase);
        for (uint i = 0; i < 64; i++)
        {
            DISPLAY_DEVICE dd = new DISPLAY_DEVICE();
            dd.cb = (uint)Marshal.SizeOf(typeof(DISPLAY_DEVICE));
            if (!EnumDisplayDevices(null, i, ref dd, 0))
            {
                break;
            }
            if (!string.IsNullOrEmpty(dd.DeviceName))
            {
                gdiAdapterByDevice[dd.DeviceName] = dd;
            }
        }

        DISPLAYCONFIG_PATH_INFO[] paths = new DISPLAYCONFIG_PATH_INFO[0];
        DISPLAYCONFIG_MODE_INFO[] modes = new DISPLAYCONFIG_MODE_INFO[0];
        uint pathCount = 0;
        uint modeCount = 0;
        int qRet = -1;

        uint queryFlags = QDC_ONLY_ACTIVE_PATHS | QDC_VIRTUAL_MODE_AWARE;
        for (int attempt = 0; attempt < 3; attempt++)
        {
            qRet = GetDisplayConfigBufferSizes(queryFlags, out pathCount, out modeCount);
            if (qRet != ERROR_SUCCESS && queryFlags != QDC_ONLY_ACTIVE_PATHS)
            {
                queryFlags = QDC_ONLY_ACTIVE_PATHS;
                qRet = GetDisplayConfigBufferSizes(queryFlags, out pathCount, out modeCount);
            }
            if (qRet != ERROR_SUCCESS)
            {
                throw new InvalidOperationException("GetDisplayConfigBufferSizes failed with code " + qRet);
            }
            if (pathCount == 0)
            {
                return new CatLinkDisplayInfo[0];
            }
            paths = new DISPLAYCONFIG_PATH_INFO[pathCount];
            modes = new DISPLAYCONFIG_MODE_INFO[modeCount > 0 ? modeCount : 1];
            uint actualPaths = pathCount;
            uint actualModes = modeCount;
            qRet = QueryDisplayConfig(queryFlags, ref actualPaths, paths, ref actualModes, modes, IntPtr.Zero);
            if (qRet == ERROR_SUCCESS)
            {
                pathCount = actualPaths;
                modeCount = actualModes;
                break;
            }
            if (qRet != ERROR_INSUFFICIENT_BUFFER)
            {
                throw new InvalidOperationException("QueryDisplayConfig failed with code " + qRet);
            }
        }

        if (qRet != ERROR_SUCCESS)
        {
            throw new InvalidOperationException("QueryDisplayConfig retry exhausted with code " + qRet);
        }

        List<CatLinkDisplayInfo> list = new List<CatLinkDisplayInfo>();
        HashSet<string> seenTargets = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        for (uint i = 0; i < pathCount; i++)
        {
            DISPLAYCONFIG_PATH_INFO p = paths[i];
            string targetKey = string.Format(
                "{0}:{1}:{2}",
                p.targetInfo.adapterId.HighPart,
                p.targetInfo.adapterId.LowPart,
                p.targetInfo.id
            );
            if (!seenTargets.Add(targetKey))
            {
                continue;
            }

            string gdiName = GetSourceName(p.sourceInfo.adapterId, p.sourceInfo.id);
            string friendlyName;
            string devicePath;
            uint outputTechnology;
            GetTargetInfo(p.targetInfo.adapterId, p.targetInfo.id, out friendlyName, out devicePath, out outputTechnology);
            string adapterPath = GetAdapterPath(p.targetInfo.adapterId);
            if (string.IsNullOrEmpty(adapterPath))
            {
                adapterPath = GetAdapterPath(p.sourceInfo.adapterId);
            }

            string adapterName = "";
            string monitorId = "";
            string monitorString = "";
            bool isPrimary = false;

            DISPLAY_DEVICE gdiAdapter;
            if (!string.IsNullOrEmpty(gdiName) && gdiAdapterByDevice.TryGetValue(gdiName, out gdiAdapter))
            {
                adapterName = gdiAdapter.DeviceString ?? "";
                if ((gdiAdapter.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE) != 0)
                {
                    isPrimary = true;
                }
                if (string.IsNullOrEmpty(devicePath))
                {
                    DISPLAY_DEVICE mon = new DISPLAY_DEVICE();
                    mon.cb = (uint)Marshal.SizeOf(typeof(DISPLAY_DEVICE));
                    if (EnumDisplayDevices(gdiName, 0, ref mon, 0))
                    {
                        monitorString = mon.DeviceString ?? "";
                        monitorId = mon.DeviceID ?? "";
                    }
                }
            }

            int width = 0;
            int height = 0;
            uint sIdx = ((p.flags & DISPLAYCONFIG_PATH_SUPPORT_VIRTUAL_MODE) != 0)
                ? ((p.sourceInfo.modeInfoIdx >> 16) & 0xFFFFu)
                : p.sourceInfo.modeInfoIdx;
            if (sIdx != 0xFFFFu && sIdx < modeCount && modes[sIdx].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE)
            {
                width = (int)modes[sIdx].sourceWidth;
                height = (int)modes[sIdx].sourceHeight;
                if (modes[sIdx].sourcePosX == 0 && modes[sIdx].sourcePosY == 0)
                {
                    isPrimary = true;
                }
            }

            Screen matchedScreen;
            if (!string.IsNullOrEmpty(gdiName) && screenByDevice.TryGetValue(gdiName, out matchedScreen))
            {
                if (matchedScreen.Primary) isPrimary = true;
                if (width <= 0) width = matchedScreen.Bounds.Width;
                if (height <= 0) height = matchedScreen.Bounds.Height;
            }

            CatLinkDisplayInfo info = new CatLinkDisplayInfo();
            info.device_name = gdiName;
            info.friendly_name = !string.IsNullOrEmpty(friendlyName) ? friendlyName : monitorString;
            info.adapter_name = adapterName;
            info.device_path = devicePath;
            info.adapter_path = adapterPath;
            info.monitor_id = monitorId;
            info.output_technology = outputTechnology;
            info.primary = isPrimary;
            info.width = width;
            info.height = height;
            info.dpi_scale_percent = GetSourceDpiPercent(p.sourceInfo.adapterId, p.sourceInfo.id);
            list.Add(info);
        }

        return list.ToArray();
    }
}
`;

const DISPLAY_RESTORE_CS = String.raw`
using System;
using System.Runtime.InteropServices;

public static class CatLinkDisplayRestoreHelper
{
    public const uint SDC_TOPOLOGY_INTERNAL = 0x00000001;
    public const uint SDC_TOPOLOGY_EXTEND = 0x00000004;
    public const uint SDC_APPLY = 0x00000080;

    [DllImport("user32.dll")]
    public static extern int SetDisplayConfig(
        uint numPathArrayElements,
        IntPtr pathArray,
        uint numModeInfoArrayElements,
        IntPtr modeInfoArray,
        uint flags
    );
}
`;

const DISPLAY_ENFORCE_VIRTUAL_CS = String.raw`
using System;
using System.Runtime.InteropServices;

public static class CatLinkVirtualExclusiveHelper
{
    private const uint QDC_ALL_PATHS = 0x00000001;
    private const uint QDC_ONLY_ACTIVE_PATHS = 0x00000002;
    private const uint QDC_VIRTUAL_MODE_AWARE = 0x00000010;
    private const uint DISPLAYCONFIG_PATH_ACTIVE = 0x00000001;
    private const uint DISPLAYCONFIG_PATH_MODE_IDX_INVALID = 0xFFFFFFFF;
    private const uint SDC_USE_SUPPLIED_DISPLAY_CONFIG = 0x00000020;
    private const uint SDC_APPLY = 0x00000080;
    private const uint SDC_ALLOW_CHANGES = 0x00000400;
    private const int DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME = 2;
    private const int DISPLAYCONFIG_DEVICE_INFO_GET_ADAPTER_NAME = 4;
    private const int DISPLAYCONFIG_DEVICE_INFO_GET_DPI_SCALE = -3;
    private const int DISPLAYCONFIG_DEVICE_INFO_SET_DPI_SCALE = -4;
    private const uint DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_VIRTUAL = 17;
    private const int ERROR_SUCCESS = 0;
    private const int ERROR_INSUFFICIENT_BUFFER = 122;
    private static readonly int[] DPI_SCALE_VALS = new int[] { 100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500 };

    [StructLayout(LayoutKind.Sequential)]
    private struct LUID { public uint LowPart; public int HighPart; }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_RATIONAL { public uint Numerator; public uint Denominator; }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_PATH_SOURCE_INFO
    {
        public LUID adapterId;
        public uint id;
        public uint modeInfoIdx;
        public uint statusFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_PATH_TARGET_INFO
    {
        public LUID adapterId;
        public uint id;
        public uint modeInfoIdx;
        public uint outputTechnology;
        public uint rotation;
        public uint scaling;
        public DISPLAYCONFIG_RATIONAL refreshRate;
        public uint scanLineOrdering;
        [MarshalAs(UnmanagedType.Bool)]
        public bool targetAvailable;
        public uint statusFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_PATH_INFO
    {
        public DISPLAYCONFIG_PATH_SOURCE_INFO sourceInfo;
        public DISPLAYCONFIG_PATH_TARGET_INFO targetInfo;
        public uint flags;
    }

    [StructLayout(LayoutKind.Explicit, Size = 64)]
    private struct DISPLAYCONFIG_MODE_INFO
    {
        [FieldOffset(0)] public uint infoType;
        [FieldOffset(4)] public uint id;
        [FieldOffset(8)] public LUID adapterId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_DEVICE_INFO_HEADER
    {
        public int type;
        public uint size;
        public LUID adapterId;
        public uint id;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DISPLAYCONFIG_TARGET_DEVICE_NAME
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        public uint flags;
        public uint outputTechnology;
        public ushort edidManufactureId;
        public ushort edidProductCodeId;
        public uint connectorInstance;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
        public string monitorFriendlyDeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string monitorDevicePath;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DISPLAYCONFIG_ADAPTER_NAME
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string adapterDevicePath;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_SOURCE_DPI_SCALE_GET
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        public int minScaleRel;
        public int curScaleRel;
        public int maxScaleRel;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_SOURCE_DPI_SCALE_SET
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        public int scaleRel;
    }

    [DllImport("user32.dll")]
    private static extern int GetDisplayConfigBufferSizes(uint flags, out uint pCnt, out uint mCnt);

    [DllImport("user32.dll")]
    private static extern int QueryDisplayConfig(
        uint flags,
        ref uint pCnt,
        [Out] DISPLAYCONFIG_PATH_INFO[] p,
        ref uint mCnt,
        [Out] DISPLAYCONFIG_MODE_INFO[] m,
        IntPtr cur
    );

    [DllImport("user32.dll")]
    private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_TARGET_DEVICE_NAME info);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_ADAPTER_NAME info);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_SOURCE_DPI_SCALE_GET info);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigSetDeviceInfo(ref DISPLAYCONFIG_SOURCE_DPI_SCALE_SET info);

    [DllImport("user32.dll")]
    private static extern int SetDisplayConfig(
        uint pCnt,
        [In] DISPLAYCONFIG_PATH_INFO[] p,
        uint mCnt,
        IntPtr m,
        uint flags
    );

    private static int FindNearestDpiIndex(int targetPercent)
    {
        int bestIdx = 0;
        int bestDiff = Math.Abs(targetPercent - DPI_SCALE_VALS[0]);
        for (int i = 1; i < DPI_SCALE_VALS.Length; i++)
        {
            int diff = Math.Abs(targetPercent - DPI_SCALE_VALS[i]);
            if (diff < bestDiff)
            {
                bestDiff = diff;
                bestIdx = i;
            }
        }
        return bestIdx;
    }

    private static int ReadSourceDpi(LUID adapterId, uint sourceId, out DISPLAYCONFIG_SOURCE_DPI_SCALE_GET raw)
    {
        raw = new DISPLAYCONFIG_SOURCE_DPI_SCALE_GET();
        raw.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_DPI_SCALE;
        raw.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_SOURCE_DPI_SCALE_GET));
        raw.header.adapterId = adapterId;
        raw.header.id = sourceId;
        int rc = DisplayConfigGetDeviceInfo(ref raw);
        if (rc != ERROR_SUCCESS) return 0;
        int idx = Math.Abs(raw.minScaleRel) + raw.curScaleRel;
        return (idx >= 0 && idx < DPI_SCALE_VALS.Length) ? DPI_SCALE_VALS[idx] : 0;
    }

    private static int ApplySourceDpi(LUID adapterId, uint sourceId, int targetPercent, out int beforePercent, out int afterPercent, out bool changed)
    {
        beforePercent = 0;
        afterPercent = 0;
        changed = false;
        if (targetPercent < 100 || targetPercent > 500) return -3;

        DISPLAYCONFIG_SOURCE_DPI_SCALE_GET cur;
        beforePercent = ReadSourceDpi(adapterId, sourceId, out cur);
        if (beforePercent <= 0) return -4;

        int targetIdx = FindNearestDpiIndex(targetPercent);
        int minAbs = Math.Abs(cur.minScaleRel);
        int desiredRel = targetIdx - minAbs;
        if (desiredRel < cur.minScaleRel) desiredRel = cur.minScaleRel;
        if (desiredRel > cur.maxScaleRel) desiredRel = cur.maxScaleRel;

        int clampedIdx = minAbs + desiredRel;
        int clampedPct = (clampedIdx >= 0 && clampedIdx < DPI_SCALE_VALS.Length) ? DPI_SCALE_VALS[clampedIdx] : targetPercent;
        if (beforePercent == clampedPct)
        {
            afterPercent = beforePercent;
            return ERROR_SUCCESS;
        }

        DISPLAYCONFIG_SOURCE_DPI_SCALE_SET setReq = new DISPLAYCONFIG_SOURCE_DPI_SCALE_SET();
        setReq.header.type = DISPLAYCONFIG_DEVICE_INFO_SET_DPI_SCALE;
        setReq.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_SOURCE_DPI_SCALE_SET));
        setReq.header.adapterId = adapterId;
        setReq.header.id = sourceId;
        setReq.scaleRel = desiredRel;
        int setRc = DisplayConfigSetDeviceInfo(ref setReq);
        changed = setRc == ERROR_SUCCESS;
        DISPLAYCONFIG_SOURCE_DPI_SCALE_GET post;
        afterPercent = ReadSourceDpi(adapterId, sourceId, out post);
        return setRc;
    }

    private static int QueryPaths(uint baseFlags, out DISPLAYCONFIG_PATH_INFO[] paths, out uint pc)
    {
        paths = new DISPLAYCONFIG_PATH_INFO[0];
        pc = 0;
        uint qFlags = baseFlags | QDC_VIRTUAL_MODE_AWARE;
        int rc = -1;
        for (int attempt = 0; attempt < 3; attempt++)
        {
            uint mc = 0;
            rc = GetDisplayConfigBufferSizes(qFlags, out pc, out mc);
            if (rc != ERROR_SUCCESS && qFlags != baseFlags)
            {
                qFlags = baseFlags;
                rc = GetDisplayConfigBufferSizes(qFlags, out pc, out mc);
            }
            if (rc != ERROR_SUCCESS || pc == 0) return rc == ERROR_SUCCESS ? -1 : rc;
            paths = new DISPLAYCONFIG_PATH_INFO[pc];
            DISPLAYCONFIG_MODE_INFO[] modes = new DISPLAYCONFIG_MODE_INFO[mc > 0 ? mc : 1];
            uint actualP = pc;
            uint actualM = mc;
            rc = QueryDisplayConfig(qFlags, ref actualP, paths, ref actualM, modes, IntPtr.Zero);
            if (rc == ERROR_SUCCESS)
            {
                pc = actualP;
                return ERROR_SUCCESS;
            }
            if (rc != ERROR_INSUFFICIENT_BUFFER) return rc;
        }
        return rc;
    }

    private static bool IsExplicitSudoVda(DISPLAYCONFIG_TARGET_DEVICE_NAME tn, DISPLAYCONFIG_ADAPTER_NAME an)
    {
        string combined = ((tn.monitorDevicePath ?? "") + " " + (tn.monitorFriendlyDeviceName ?? "") + " " + (an.adapterDevicePath ?? "")).ToLowerInvariant();
        return combined.Contains("smkd1ce") ||
            combined.Contains("display#smk") ||
            combined.Contains("sudovda") ||
            combined.Contains("sudomaker");
    }

    private static bool IsFallbackVirtualTarget(DISPLAYCONFIG_TARGET_DEVICE_NAME tn, DISPLAYCONFIG_ADAPTER_NAME an)
    {
        if (tn.outputTechnology != DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_VIRTUAL) return false;
        string combined = ((tn.monitorDevicePath ?? "") + " " + (tn.monitorFriendlyDeviceName ?? "") + " " + (an.adapterDevicePath ?? "")).ToLowerInvariant();
        if (combined.Contains("gameviewer") || combined.Contains("parsec") || combined.Contains("spacedesk") ||
            combined.Contains("oray") || combined.Contains("todesk") || combined.Contains("sunlogin"))
        {
            return false;
        }
        return true;
    }

    public static int EnforceVirtualOnly(
        int preferredDpiPercent,
        out bool foundVirtual,
        out string matchedDevicePath,
        out int detectedPhysicalDpi,
        out int appliedDpiPercent,
        out int dpiSetRc
    )
    {
        foundVirtual = false;
        matchedDevicePath = "";
        detectedPhysicalDpi = 0;
        appliedDpiPercent = 0;
        dpiSetRc = -1;

        DISPLAYCONFIG_PATH_INFO[] paths;
        uint pc;
        int rc = QueryPaths(QDC_ALL_PATHS, out paths, out pc);
        if (rc != ERROR_SUCCESS) return rc;

        DISPLAYCONFIG_PATH_INFO? best = null;
        int bestScore = int.MinValue;
        string bestPath = "";

        for (uint i = 0; i < pc; i++)
        {
            DISPLAYCONFIG_PATH_INFO p = paths[i];
            if (!p.targetInfo.targetAvailable) continue;

            DISPLAYCONFIG_TARGET_DEVICE_NAME tn = new DISPLAYCONFIG_TARGET_DEVICE_NAME();
            tn.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
            tn.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_TARGET_DEVICE_NAME));
            tn.header.adapterId = p.targetInfo.adapterId;
            tn.header.id = p.targetInfo.id;
            DisplayConfigGetDeviceInfo(ref tn);

            DISPLAYCONFIG_ADAPTER_NAME an = new DISPLAYCONFIG_ADAPTER_NAME();
            an.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_ADAPTER_NAME;
            an.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_ADAPTER_NAME));
            an.header.adapterId = p.targetInfo.adapterId;
            an.header.id = 0;
            DisplayConfigGetDeviceInfo(ref an);

            bool isExplicit = IsExplicitSudoVda(tn, an);
            bool isFallbackVirt = !isExplicit && IsFallbackVirtualTarget(tn, an);
            bool isActive = (p.flags & DISPLAYCONFIG_PATH_ACTIVE) != 0;

            if (!isExplicit && !isFallbackVirt)
            {
                if (isActive && detectedPhysicalDpi == 0)
                {
                    DISPLAYCONFIG_SOURCE_DPI_SCALE_GET physRaw;
                    int pDpi = ReadSourceDpi(p.sourceInfo.adapterId, p.sourceInfo.id, out physRaw);
                    if (pDpi >= 100) detectedPhysicalDpi = pDpi;
                }
                continue;
            }

            bool sameAdapter = p.sourceInfo.adapterId.LowPart == p.targetInfo.adapterId.LowPart &&
                p.sourceInfo.adapterId.HighPart == p.targetInfo.adapterId.HighPart;

            int score = (isExplicit ? 1000 : 0) + (isActive ? 100 : 0) + (sameAdapter ? 10 : 0);
            if (!best.HasValue || score > bestScore || (score == bestScore && p.sourceInfo.id < best.Value.sourceInfo.id))
            {
                best = p;
                bestScore = score;
                bestPath = tn.monitorDevicePath ?? "";
            }
        }

        if (!best.HasValue)
        {
            return -2;
        }

        foundVirtual = true;
        matchedDevicePath = bestPath;
        DISPLAYCONFIG_PATH_INFO single = best.Value;
        single.flags = DISPLAYCONFIG_PATH_ACTIVE;
        single.sourceInfo.modeInfoIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
        single.targetInfo.modeInfoIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;

        // Intentionally omit SDC_SAVE_TO_DATABASE so non-privacy virtual sessions keep physical screens lit.
        int setRc = SetDisplayConfig(
            1,
            new DISPLAYCONFIG_PATH_INFO[] { single },
            0,
            IntPtr.Zero,
            SDC_APPLY | SDC_USE_SUPPLIED_DISPLAY_CONFIG | SDC_ALLOW_CHANGES
        );

        int effectiveDpi = preferredDpiPercent >= 100 ? preferredDpiPercent : detectedPhysicalDpi;
        if (setRc == ERROR_SUCCESS && effectiveDpi >= 100)
        {
            System.Threading.Thread.Sleep(250);
            int beforePct;
            int afterPct;
            bool changed;
            string syncPath;
            dpiSetRc = SyncActiveVirtualDpi(effectiveDpi, out beforePct, out afterPct, out changed, out syncPath);
            appliedDpiPercent = afterPct;
        }
        return setRc;
    }

    public static int SyncActiveVirtualDpi(
        int targetDpiPercent,
        out int beforePercent,
        out int afterPercent,
        out bool changed,
        out string matchedDevicePath
    )
    {
        beforePercent = 0;
        afterPercent = 0;
        changed = false;
        matchedDevicePath = "";
        if (targetDpiPercent < 100 || targetDpiPercent > 500) return -3;

        DISPLAYCONFIG_PATH_INFO[] paths;
        uint pc;
        int rc = QueryPaths(QDC_ONLY_ACTIVE_PATHS, out paths, out pc);
        if (rc != ERROR_SUCCESS) return rc;

        DISPLAYCONFIG_PATH_INFO? best = null;
        int bestScore = int.MinValue;
        string bestPath = "";

        for (uint i = 0; i < pc; i++)
        {
            DISPLAYCONFIG_PATH_INFO p = paths[i];
            DISPLAYCONFIG_TARGET_DEVICE_NAME tn = new DISPLAYCONFIG_TARGET_DEVICE_NAME();
            tn.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
            tn.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_TARGET_DEVICE_NAME));
            tn.header.adapterId = p.targetInfo.adapterId;
            tn.header.id = p.targetInfo.id;
            DisplayConfigGetDeviceInfo(ref tn);

            DISPLAYCONFIG_ADAPTER_NAME an = new DISPLAYCONFIG_ADAPTER_NAME();
            an.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_ADAPTER_NAME;
            an.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_ADAPTER_NAME));
            an.header.adapterId = p.targetInfo.adapterId;
            an.header.id = 0;
            DisplayConfigGetDeviceInfo(ref an);

            bool isExplicit = IsExplicitSudoVda(tn, an);
            if (!isExplicit && !IsFallbackVirtualTarget(tn, an)) continue;

            int score = isExplicit ? 1000 : 100;
            if (!best.HasValue || score > bestScore)
            {
                best = p;
                bestScore = score;
                bestPath = tn.monitorDevicePath ?? "";
            }
        }

        if (!best.HasValue) return -2;
        matchedDevicePath = bestPath;
        return ApplySourceDpi(best.Value.sourceInfo.adapterId, best.Value.sourceInfo.id, targetDpiPercent, out beforePercent, out afterPercent, out changed);
    }
}
`;

function buildPrivacyCurtainPsScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "Add-Type -ReferencedAssemblies @('System.Windows.Forms', 'System.Drawing') -TypeDefinition @'",
    PRIVACY_CURTAIN_CS.trim(),
    "'@",
    "$parentPid = 0",
    "if ($env:CATLINK_PRIVACY_PARENT_PID) { [void][int]::TryParse($env:CATLINK_PRIVACY_PARENT_PID, [ref]$parentPid) }",
    "$watchdogMs = 5000",
    "if ($env:CATLINK_PRIVACY_WATCHDOG_MS) { [void][long]::TryParse($env:CATLINK_PRIVACY_WATCHDOG_MS, [ref]$watchdogMs) }",
    "$code = [CatLinkPrivacyCurtainForm]::RunHost($parentPid, $watchdogMs)",
    "exit $code",
  ].join("\r\n");
}

function buildDisplayTopologyPsScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "Add-Type -ReferencedAssemblies @('System.Windows.Forms', 'System.Drawing') -TypeDefinition @'",
    DISPLAY_TOPOLOGY_CS.trim(),
    "'@",
    "$items = [CatLinkDisplayTopologyProbe]::QueryActiveDisplays()",
    "$fallbackAdapter = ''",
    "$needFallback = $false",
    "foreach ($it in $items) { if ([string]::IsNullOrWhiteSpace($it.adapter_name)) { $needFallback = $true; break } }",
    "if ($needFallback) {",
    "  try {",
    "    $vcs = Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue",
    "    foreach ($vc in $vcs) {",
    "      if ($vc -and $vc.Name -and ($vc.Name -notmatch 'SudoMaker|SudoVDA|Virtual Display|IddSample|Indirect Display|Parsec|GameViewer|ToDesk')) {",
    "        $fallbackAdapter = [string]$vc.Name",
    "        break",
    "      }",
    "    }",
    "  } catch {}",
    "}",
    "$out = @()",
    "foreach ($it in $items) {",
    "  $an = if ([string]::IsNullOrWhiteSpace($it.adapter_name)) { $fallbackAdapter } else { [string]$it.adapter_name }",
    "  $out += @{",
    "    device_name = [string]$it.device_name",
    "    friendly_name = [string]$it.friendly_name",
    "    adapter_name = $an",
    "    device_path = [string]$it.device_path",
    "    adapter_path = [string]$it.adapter_path",
    "    monitor_id = [string]$it.monitor_id",
    "    output_technology = [uint32]$it.output_technology",
    "    primary = [bool]$it.primary",
    "    width = [int]$it.width",
    "    height = [int]$it.height",
    "    dpi_scale_percent = [int]$it.dpi_scale_percent",
    "  }",
    "}",
    "@{ ok = $true; displays = $out } | ConvertTo-Json -Depth 5 -Compress",
  ].join("\r\n");
}

function buildDisplayRestorePsScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "Add-Type -TypeDefinition @'",
    DISPLAY_RESTORE_CS.trim(),
    "'@",
    "$method = 'SDC_TOPOLOGY_EXTEND'",
    "$flagsExtend = [uint32]([CatLinkDisplayRestoreHelper]::SDC_TOPOLOGY_EXTEND -bor [CatLinkDisplayRestoreHelper]::SDC_APPLY)",
    "$ret = [CatLinkDisplayRestoreHelper]::SetDisplayConfig(0, [IntPtr]::Zero, 0, [IntPtr]::Zero, $flagsExtend)",
    "if ($ret -ne 0) {",
    "  $method = 'SDC_TOPOLOGY_INTERNAL'",
    "  $flagsInternal = [uint32]([CatLinkDisplayRestoreHelper]::SDC_TOPOLOGY_INTERNAL -bor [CatLinkDisplayRestoreHelper]::SDC_APPLY)",
    "  $ret = [CatLinkDisplayRestoreHelper]::SetDisplayConfig(0, [IntPtr]::Zero, 0, [IntPtr]::Zero, $flagsInternal)",
    "}",
    "@{ return_code = [int]$ret; method = $method } | ConvertTo-Json -Compress",
  ].join("\r\n");
}

/**
 * Starts an isolated Win32 black privacy curtain overlay covering the entire virtual desktop
 * with verified WDA_EXCLUDEFROMCAPTURE (0x11) so remote capture sees through while local monitors stay dark.
 * Protected by 4 fail-safe exits: heartbeat watchdog, parent PID monitor, Ctrl+Alt+Shift+End hotkey, and stdin EOF/quit.
 */
export async function startWin32PrivacyCurtain({
  onEvent,
  onExit,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  watchdogTimeoutMs = DEFAULT_WATCHDOG_TIMEOUT_MS,
  signal = null,
} = {}) {
  if (process.platform !== "win32") {
    return makeErrorResult("PRIVACY_UNSUPPORTED_PLATFORM", "Win32 privacy curtain requires Windows");
  }
  if (signal?.aborted) {
    return makeErrorResult("PRIVACY_CURTAIN_ABORTED", "Win32 privacy curtain start was aborted before spawn");
  }

  const safeHeartbeatMs = clampInt(heartbeatMs, DEFAULT_HEARTBEAT_MS, 100, 30_000);
  const safeWatchdogMs = clampInt(watchdogTimeoutMs, DEFAULT_WATCHDOG_TIMEOUT_MS, 500, 60_000);
  const ps = buildPrivacyCurtainPsScript();

  let child;
  try {
    child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-Command", ps],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          CATLINK_PRIVACY_PARENT_PID: String(process.pid),
          CATLINK_PRIVACY_WATCHDOG_MS: String(safeWatchdogMs),
        },
      }
    );
  } catch (err) {
    return makeErrorResult(
      "PRIVACY_CURTAIN_SPAWN_FAILED",
      `Failed to spawn Win32 privacy curtain host: ${err?.message ?? err}`
    );
  }

  let active = false;
  let startedAtMs = 0;
  let heartbeatTimer = null;
  let exitNotified = false;
  let stopPromise = null;
  let lastEventReason = null;
  const stderrChunks = [];

  const rl = readline.createInterface({ input: child.stdout });
  child.stdin?.on("error", () => {});
  child.stderr?.on("data", (chunk) => {
    if (stderrChunks.length < 16) {
      stderrChunks.push(String(chunk));
    }
  });

  const clearHeartbeat = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const writeStdinSafe = (text) => {
    try {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(text);
      }
    } catch {
      // Ignore EPIPE / closed stream errors during shutdown
    }
  };

  const forceKillChild = ({ ignoreKilledFlag = false } = {}) => {
    if (child.exitCode === null && (ignoreKilledFlag || !child.killed)) {
      try {
        child.kill();
      } catch {
      }
    }
  };

  const emitEventSafe = (ev) => {
    if (typeof onEvent === "function") {
      try {
        onEvent(ev);
      } catch {
      }
    }
  };

  const notifyExitOnce = (code, signal) => {
    if (exitNotified) return;
    exitNotified = true;
    active = false;
    clearHeartbeat();
    try {
      rl.close();
    } catch {
    }
    const reason =
      lastEventReason ||
      (signal ? `signal:${signal}` : code === 0 ? "exited" : `exit_${code ?? "unknown"}`);
    if (typeof onExit === "function") {
      try {
        onExit({ code, signal, reason });
      } catch {
      }
    }
  };

  const stop = () => {
    if (stopPromise) return stopPromise;
    stopPromise = new Promise((resolve) => {
      if (!lastEventReason) {
        lastEventReason = "stopped";
      }
      clearHeartbeat();

      if (child.exitCode !== null) {
        active = false;
        resolve();
        return;
      }

      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        clearTimeout(hardTimer);
        active = false;
        resolve();
      };

      child.once("exit", finish);

      writeStdinSafe("quit\n");
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
      }

      const killTimer = setTimeout(() => {
        forceKillChild();
      }, STOP_GRACE_MS);
      killTimer.unref?.();

      const hardTimer = setTimeout(() => {
        forceKillChild({ ignoreKilledFlag: true });
        finish();
      }, STOP_GRACE_MS + 1_000);
      hardTimer.unref?.();
    });
    return stopPromise;
  };

  return await new Promise((resolve) => {
    let settled = false;

    const onAbort = () => {
      settleFailure("PRIVACY_CURTAIN_ABORTED", "Win32 privacy curtain start was aborted");
    };
    const detachAbort = () => {
      if (signal && typeof signal.removeEventListener === "function") {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {}
      }
    };

    const settleFailure = (code, message) => {
      if (settled) return;
      settled = true;
      detachAbort();
      clearTimeout(readyTimer);
      clearHeartbeat();
      try {
        rl.close();
      } catch {
      }
      writeStdinSafe("quit\n");
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
      }
      forceKillChild({ ignoreKilledFlag: true });
      resolve(makeErrorResult(code, message));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const readyTimer = setTimeout(() => {
      settleFailure(
        "PRIVACY_CURTAIN_TIMEOUT",
        `Timed out after ${DEFAULT_READY_TIMEOUT_MS}ms waiting for Win32 privacy curtain ready event`
      );
    }, DEFAULT_READY_TIMEOUT_MS);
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

      if (!settled) {
        if (ev.event === "ready") {
          const affinity = Number(ev.affinity);
          if (affinity !== WDA_EXCLUDEFROMCAPTURE) {
            settleFailure(
              "PRIVACY_CURTAIN_UNSUPPORTED",
              `Unexpected display affinity value: ${ev.affinity} (expected ${WDA_EXCLUDEFROMCAPTURE})`
            );
            return;
          }
          settled = true;
          detachAbort();
          clearTimeout(readyTimer);
          active = true;
          startedAtMs = Date.now();

          heartbeatTimer = setInterval(() => {
            if (!active || child.exitCode !== null) {
              clearHeartbeat();
              return;
            }
            writeStdinSafe("ping\n");
          }, safeHeartbeatMs);
          heartbeatTimer.unref?.();

          emitEventSafe(ev);
          resolve({
            ok: true,
            pid: child.pid ?? null,
            startedAtMs,
            affinity,
            hotkey_registered: Boolean(ev.hotkey_registered),
            hotkey_combo: typeof ev.hotkey_combo === "string" ? ev.hotkey_combo : "none",
            dpi_awareness: typeof ev.dpi_awareness === "string" ? ev.dpi_awareness : "unknown",
            bounds: ev.bounds ?? null,
            stop,
            isActive: () => active && child.exitCode === null && !child.killed,
          });
          return;
        }
        if (ev.event === "error") {
          lastEventReason = String(ev.code || "error");
          emitEventSafe(ev);
          settleFailure(
            String(ev.code || "PRIVACY_CURTAIN_UNSUPPORTED"),
            String(ev.message || "Win32 privacy curtain initialization failed")
          );
          return;
        }
      }

      if (typeof ev.event === "string" && ev.event !== "display_change") {
        lastEventReason = ev.event;
      }
      emitEventSafe(ev);
    });

    child.on("error", (err) => {
      if (!settled) {
        settleFailure(
          "PRIVACY_CURTAIN_SPAWN_FAILED",
          `Win32 privacy curtain process error: ${err?.message ?? err}`
        );
      } else {
        notifyExitOnce(null, null);
      }
    });

    child.once("exit", (code, signal) => {
      if (!settled) {
        const stderrText = stderrChunks.join("").trim().slice(0, 400);
        const detail = stderrText ? `: ${stderrText}` : "";
        settleFailure(
          "PRIVACY_CURTAIN_START_FAILED",
          `Win32 privacy curtain exited before ready (code=${code}, signal=${signal})${detail}`
        );
      } else {
        notifyExitOnce(code, signal);
      }
    });
  });
}

/**
 * Queries active Win32 display topology via CCD APIs (QueryDisplayConfig + DisplayConfigGetDeviceInfo)
 * combined with EnumDisplayDevices / Screen.AllScreens and classifies physical vs virtual / SudoVDA displays.
 */
export async function queryWin32DisplayTopology({ timeoutMs = 6_000, signal = null } = {}) {
  if (process.platform !== "win32" || signal?.aborted) {
    return {
      ok: false,
      total_active: 0,
      physical_active_count: 0,
      virtual_active_count: 0,
      sudovda_active: false,
      displays: [],
    };
  }

  const safeTimeoutMs = clampInt(timeoutMs, 6_000, 1_000, 30_000);
  const ps = buildDisplayTopologyPsScript();

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-Command", ps],
      {
        encoding: "utf8",
        timeout: safeTimeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      }
    );
    const line = String(stdout ?? "").trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
    if (!line) {
      return {
        ...makeErrorResult("DISPLAY_TOPOLOGY_EMPTY", "Win32 display topology query returned empty output"),
        total_active: 0,
        physical_active_count: 0,
        virtual_active_count: 0,
        sudovda_active: false,
        displays: [],
      };
    }

    const parsed = JSON.parse(line);
    const rawItems = Array.isArray(parsed?.displays)
      ? parsed.displays
      : parsed?.displays && typeof parsed.displays === "object"
        ? [parsed.displays]
        : [];

    const displays = rawItems.map((item) => {
      const device_name = String(item?.device_name ?? "");
      const friendly_name = String(item?.friendly_name ?? "");
      const adapter_name = String(item?.adapter_name ?? "");
      const { is_virtual, is_sudovda } = classifyDisplay({
        friendly_name,
        adapter_name,
        device_path: item?.device_path,
        adapter_path: item?.adapter_path,
        monitor_id: item?.monitor_id,
        output_technology: item?.output_technology,
      });
      return {
        device_name,
        friendly_name,
        adapter_name,
        is_virtual,
        is_sudovda,
        primary: Boolean(item?.primary),
        width: Number(item?.width) || 0,
        height: Number(item?.height) || 0,
        dpi_scale_percent: normalizeWin32DpiPercent(item?.dpi_scale_percent),
      };
    });

    const total_active = displays.length;
    const virtual_active_count = displays.filter((d) => d.is_virtual).length;
    const physical_active_count = total_active - virtual_active_count;
    const sudovda_active = displays.some((d) => d.is_sudovda);
    const primaryPhysical =
      displays.find((d) => !d.is_virtual && d.primary && d.dpi_scale_percent >= 100) ||
      displays.find((d) => !d.is_virtual && d.dpi_scale_percent >= 100) ||
      null;
    const activeVirtual =
      displays.find((d) => d.is_sudovda && d.dpi_scale_percent >= 100) ||
      displays.find((d) => d.is_virtual && d.dpi_scale_percent >= 100) ||
      null;

    return {
      ok: true,
      total_active,
      physical_active_count,
      virtual_active_count,
      sudovda_active,
      physical_primary_dpi_percent: primaryPhysical ? primaryPhysical.dpi_scale_percent : 0,
      virtual_dpi_percent: activeVirtual ? activeVirtual.dpi_scale_percent : 0,
      displays,
    };
  } catch (err) {
    const code = err?.killed ? "DISPLAY_TOPOLOGY_TIMEOUT" : "DISPLAY_TOPOLOGY_FAILED";
    const detail = String(err?.stderr || err?.message || err).trim().slice(0, 500);
    return {
      ...makeErrorResult(code, `Failed to query Win32 display topology: ${detail}`),
      total_active: 0,
      physical_active_count: 0,
      virtual_active_count: 0,
      sudovda_active: false,
      displays: [],
    };
  }
}

/**
 * Restores Windows physical display topology via SetDisplayConfig (EXTEND -> INTERNAL fallback),
 * then waits 300ms and re-queries active display topology.
 */
export async function restoreWin32PhysicalDisplays({ timeoutMs = 5_000, signal = null } = {}) {
  if (process.platform !== "win32" || signal?.aborted) {
    return {
      ok: false,
      method: "unsupported",
      physical_active_count: 0,
      displays: [],
    };
  }

  const safeTimeoutMs = clampInt(timeoutMs, 5_000, 1_500, 30_000);
  const ps = buildDisplayRestorePsScript();
  const startedAt = Date.now();

  let return_code = -1;
  let method = "SDC_TOPOLOGY_EXTEND";

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-Command", ps],
      {
        encoding: "utf8",
        timeout: safeTimeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      }
    );
    const line = String(stdout ?? "").trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
    const parsed = line ? JSON.parse(line) : {};
    return_code = Number.isFinite(Number(parsed?.return_code)) ? Number(parsed.return_code) : -1;
    method = typeof parsed?.method === "string" && parsed.method ? parsed.method : method;
  } catch (err) {
    const code = err?.killed ? "DISPLAY_RESTORE_TIMEOUT" : "DISPLAY_RESTORE_FAILED";
    const detail = String(err?.stderr || err?.message || err).trim().slice(0, 500);
    return {
      ...makeErrorResult(code, `Failed to restore Win32 physical displays: ${detail}`),
      return_code: -1,
      method: "error",
      physical_active_count: 0,
      total_active: 0,
      displays: [],
    };
  }

  await delay(300, signal);

  const elapsed = Date.now() - startedAt;
  const queryTimeoutMs = Math.max(2_000, safeTimeoutMs - elapsed);
  const topo = await queryWin32DisplayTopology({ timeoutMs: queryTimeoutMs, signal });

  return {
    ok: return_code === 0,
    return_code,
    method,
    physical_active_count: topo.physical_active_count,
    total_active: topo.total_active,
    displays: topo.displays,
  };
}

function buildEnforceVirtualExclusivePsScript(targetDpiPercent = 0) {
  const safeDpi = normalizeWin32DpiPercent(targetDpiPercent);
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "Add-Type -TypeDefinition @'",
    DISPLAY_ENFORCE_VIRTUAL_CS.trim(),
    "'@",
    "$found = $false",
    "$matchedPath = ''",
    "$detectedDpi = 0",
    "$appliedDpi = 0",
    "$dpiRc = -1",
    `$rc = [CatLinkVirtualExclusiveHelper]::EnforceVirtualOnly(${safeDpi}, [ref]$found, [ref]$matchedPath, [ref]$detectedDpi, [ref]$appliedDpi, [ref]$dpiRc)`,
    "@{ return_code = $rc; found_virtual = $found; matched_device_path = $matchedPath; detected_physical_dpi_percent = $detectedDpi; applied_dpi_percent = $appliedDpi; dpi_set_rc = $dpiRc } | ConvertTo-Json -Compress",
  ].join("\r\n");
}

function buildSyncVirtualDpiPsScript(targetDpiPercent) {
  const safeDpi = normalizeWin32DpiPercent(targetDpiPercent);
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "Add-Type -TypeDefinition @'",
    DISPLAY_ENFORCE_VIRTUAL_CS.trim(),
    "'@",
    "$beforePct = 0",
    "$afterPct = 0",
    "$changed = $false",
    "$matchedPath = ''",
    `$rc = [CatLinkVirtualExclusiveHelper]::SyncActiveVirtualDpi(${safeDpi}, [ref]$beforePct, [ref]$afterPct, [ref]$changed, [ref]$matchedPath)`,
    "@{ return_code = $rc; before_dpi_percent = $beforePct; after_dpi_percent = $afterPct; changed = $changed; matched_device_path = $matchedPath } | ConvertTo-Json -Compress",
  ].join("\r\n");
}

/**
 * Enforces hardware-blanking virtual-exclusive topology via Win32 CCD SetDisplayConfig (without
 * SDC_SAVE_TO_DATABASE) whenever an available SudoVDA virtual display exists, resolving hybrid-GPU
 * / Windows 10 Clone-mode laptops where Apollo's GetAddedDisplayName() times out and skips blanking.
 * Also reads the physical primary display's DPI scale beforehand and syncs it to SudoVDA immediately.
 * Refuses to change display topology if no available SudoVDA virtual target is present.
 */
export async function enforceWin32VirtualExclusiveDisplay({ targetDpiPercent = 0, timeoutMs = 6_000, signal = null } = {}) {
  if (process.platform !== "win32" || signal?.aborted) {
    return {
      ok: false,
      error_code: "PRIVACY_UNSUPPORTED_PLATFORM",
      return_code: -1,
      found_virtual: false,
      physical_active_count: 0,
      virtual_active_count: 0,
      sudovda_active: false,
      detected_physical_dpi_percent: 0,
      applied_dpi_percent: 0,
      displays: [],
    };
  }

  const safeTimeoutMs = clampInt(timeoutMs, 6_000, 1_500, 30_000);
  const ps = buildEnforceVirtualExclusivePsScript(targetDpiPercent);
  const startedAt = Date.now();

  let return_code = -1;
  let found_virtual = false;
  let matched_device_path = "";
  let detected_physical_dpi_percent = 0;
  let applied_dpi_percent = 0;
  let dpi_set_rc = -1;

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-Command", ps],
      {
        encoding: "utf8",
        timeout: safeTimeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      }
    );
    const line = String(stdout ?? "").trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
    const parsed = line ? JSON.parse(line) : {};
    return_code = Number.isFinite(Number(parsed?.return_code)) ? Number(parsed.return_code) : -1;
    found_virtual = Boolean(parsed?.found_virtual);
    matched_device_path = typeof parsed?.matched_device_path === "string" ? parsed.matched_device_path : "";
    detected_physical_dpi_percent = normalizeWin32DpiPercent(parsed?.detected_physical_dpi_percent);
    applied_dpi_percent = normalizeWin32DpiPercent(parsed?.applied_dpi_percent);
    dpi_set_rc = Number.isFinite(Number(parsed?.dpi_set_rc)) ? Number(parsed.dpi_set_rc) : -1;
  } catch (err) {
    const code = err?.killed ? "DISPLAY_ENFORCE_TIMEOUT" : "DISPLAY_ENFORCE_FAILED";
    const detail = String(err?.stderr || err?.message || err).trim().slice(0, 500);
    return {
      ...makeErrorResult(code, `Failed to enforce virtual-exclusive display topology: ${detail}`),
      return_code: -1,
      found_virtual: false,
      physical_active_count: 0,
      virtual_active_count: 0,
      sudovda_active: false,
      detected_physical_dpi_percent: 0,
      applied_dpi_percent: 0,
      displays: [],
    };
  }

  if (!found_virtual) {
    return {
      ok: false,
      error_code: "VIRTUAL_DISPLAY_NOT_FOUND",
      error_message: "No available SudoVDA virtual display target found; refusing to deactivate physical displays",
      return_code,
      found_virtual: false,
      physical_active_count: 0,
      virtual_active_count: 0,
      sudovda_active: false,
      detected_physical_dpi_percent,
      applied_dpi_percent: 0,
      displays: [],
    };
  }

  await delay(300, signal);

  const elapsed = Date.now() - startedAt;
  const queryTimeoutMs = Math.max(2_000, safeTimeoutMs - elapsed);
  const topo = await queryWin32DisplayTopology({ timeoutMs: queryTimeoutMs, signal });

  return {
    ok: return_code === 0 && topo.ok && topo.physical_active_count === 0 && topo.virtual_active_count >= 1,
    return_code,
    found_virtual,
    matched_device_path,
    detected_physical_dpi_percent,
    applied_dpi_percent: applied_dpi_percent || topo.virtual_dpi_percent || 0,
    dpi_set_rc,
    physical_active_count: topo.physical_active_count,
    virtual_active_count: topo.virtual_active_count,
    sudovda_active: topo.sudovda_active,
    virtual_dpi_percent: topo.virtual_dpi_percent,
    total_active: topo.total_active,
    displays: topo.displays,
  };
}

/**
 * Synchronizes the active SudoVDA virtual display's Windows DPI scale percentage (e.g. 150%)
 * to match the host's physical primary display. Strictly refuses to touch physical displays.
 */
export async function syncWin32VirtualDisplayDpi({ targetDpiPercent = 0, timeoutMs = 5_000, signal = null } = {}) {
  const safeTarget = normalizeWin32DpiPercent(targetDpiPercent);
  if (safeTarget < 100) {
    return {
      ok: false,
      error_code: "INVALID_DPI_TARGET",
      error_message: "targetDpiPercent must be between 100 and 500",
      target_dpi_percent: 0,
      before_dpi_percent: 0,
      after_dpi_percent: 0,
      changed: false,
    };
  }
  if (process.platform !== "win32" || signal?.aborted) {
    return {
      ok: false,
      error_code: "PRIVACY_UNSUPPORTED_PLATFORM",
      target_dpi_percent: safeTarget,
      before_dpi_percent: 0,
      after_dpi_percent: 0,
      changed: false,
    };
  }

  const safeTimeoutMs = clampInt(timeoutMs, 5_000, 1_500, 30_000);
  const ps = buildSyncVirtualDpiPsScript(safeTarget);

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-Command", ps],
      {
        encoding: "utf8",
        timeout: safeTimeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      }
    );
    const line = String(stdout ?? "").trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
    const parsed = line ? JSON.parse(line) : {};
    const return_code = Number.isFinite(Number(parsed?.return_code)) ? Number(parsed.return_code) : -1;
    const before_dpi_percent = normalizeWin32DpiPercent(parsed?.before_dpi_percent);
    const after_dpi_percent = normalizeWin32DpiPercent(parsed?.after_dpi_percent);
    const changed = Boolean(parsed?.changed);
    const matched_device_path = typeof parsed?.matched_device_path === "string" ? parsed.matched_device_path : "";
    if (return_code === -2) {
      return {
        ok: false,
        error_code: "VIRTUAL_DISPLAY_NOT_FOUND",
        error_message: "No active SudoVDA virtual display found for DPI synchronization",
        return_code,
        target_dpi_percent: safeTarget,
        before_dpi_percent: 0,
        after_dpi_percent: 0,
        changed: false,
        matched_device_path: "",
      };
    }
    return {
      ok: return_code === 0 && after_dpi_percent === safeTarget,
      return_code,
      target_dpi_percent: safeTarget,
      before_dpi_percent,
      after_dpi_percent,
      changed,
      matched_device_path,
    };
  } catch (err) {
    const code = err?.killed ? "DISPLAY_DPI_SYNC_TIMEOUT" : "DISPLAY_DPI_SYNC_FAILED";
    const detail = String(err?.stderr || err?.message || err).trim().slice(0, 500);
    return {
      ...makeErrorResult(code, `Failed to synchronize Win32 virtual display DPI: ${detail}`),
      return_code: -1,
      target_dpi_percent: safeTarget,
      before_dpi_percent: 0,
      after_dpi_percent: 0,
      changed: false,
    };
  }
}
