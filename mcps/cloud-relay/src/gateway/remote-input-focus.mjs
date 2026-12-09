import { spawn } from "node:child_process";
import readline from "node:readline";

const DEFAULT_IDLE_EXIT_MS = 90_000;
const DEFAULT_WARM_TIMEOUT_MS = 450;
const DEFAULT_COLD_TIMEOUT_MS = 2_500;
const DEFAULT_POINTER_TOLERANCE_PX = 12;
const MAX_CONSECUTIVE_CRASHES = 3;
const CRASH_COOLDOWN_MS = 5_000;

const STATE_SYSTEM_READONLY = 0x0040;
const ES_READONLY = 0x0800;

export const UIA_CONTROL_TYPE_NAMES = Object.freeze({
  50000: "Button",
  50001: "Calendar",
  50002: "CheckBox",
  50003: "ComboBox",
  50004: "Edit",
  50005: "Hyperlink",
  50006: "Image",
  50007: "ListItem",
  50008: "List",
  50009: "Menu",
  50010: "MenuBar",
  50011: "MenuItem",
  50012: "ProgressBar",
  50013: "RadioButton",
  50014: "ScrollBar",
  50015: "Slider",
  50016: "Spinner",
  50017: "StatusBar",
  50018: "Tab",
  50019: "TabItem",
  50020: "Text",
  50021: "ToolBar",
  50022: "ToolTip",
  50023: "Tree",
  50024: "TreeItem",
  50025: "Custom",
  50026: "Group",
  50027: "Thumb",
  50028: "DataGrid",
  50029: "DataItem",
  50030: "Document",
  50031: "SplitButton",
  50032: "Window",
  50033: "Pane",
  50034: "Header",
  50035: "HeaderItem",
  50036: "Table",
  50037: "TitleBar",
  50038: "Separator",
  50039: "SemanticZoom",
  50040: "AppBar",
});

const NON_EDITABLE_CONTROL_TYPES = new Set([
  "Button",
  "Calendar",
  "CheckBox",
  "RadioButton",
  "Menu",
  "MenuBar",
  "MenuItem",
  "Tab",
  "TabItem",
  "Hyperlink",
  "Image",
  "ScrollBar",
  "Slider",
  "TitleBar",
  "ToolBar",
  "StatusBar",
  "List",
  "ListItem",
  "Tree",
  "TreeItem",
  "Header",
  "HeaderItem",
  "Thumb",
  "Separator",
  "ProgressBar",
  "SplitButton",
  "ToolTip",
  "AppBar",
]);

const TERMINAL_PROCESS_NAMES = new Set([
  "windowsterminal",
  "cmd",
  "powershell",
  "pwsh",
  "openconsole",
  "conhost",
  "mintty",
  "wezterm-gui",
  "alacritty",
  "kitty",
  "tabby",
  "hyper",
]);

const TERMINAL_CLASS_RE = /(?:^consolewindowclass$|^pseudoconsolewindow$|^cascadia_hosting_window_class$|^termcontrol$|^mintty$|^org\.wezfurlong\.wezterm$)/i;
const WIN32_EDIT_CLASS_RE = /^(?:edit|richedit|tmemo|tedit)/i;
const EDITABLE_ARIA_ROLES = new Set(["textbox", "searchbox"]);

const FOCUS_PROBE_CSHARP = String.raw`
using System;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

[StructLayout(LayoutKind.Sequential)]
public struct CatLinkPoint { public int X; public int Y; }

[ComImport, Guid("B32A92B5-BC25-4078-9C08-D7EE95C48E03"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ICatLinkUiaCacheRequest {
  void AddProperty(int propertyId);
  void AddPattern(int patternId);
  ICatLinkUiaCacheRequest Clone();
  int TreeScope { get; set; }
  IntPtr TreeFilter { get; set; }
  int AutomationElementMode { get; set; }
}

[ComImport, Guid("D22108AA-8AC5-49A5-837B-37BBB3D7591E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ICatLinkUiaElement {
  void SetFocus();
  void GetRuntimeId(out IntPtr runtimeId);
  void FindFirst(int scope, IntPtr condition, out ICatLinkUiaElement found);
  void FindAll(int scope, IntPtr condition, out IntPtr found);
  void FindFirstBuildCache(int scope, IntPtr condition, ICatLinkUiaCacheRequest cacheRequest, out ICatLinkUiaElement found);
  void FindAllBuildCache(int scope, IntPtr condition, ICatLinkUiaCacheRequest cacheRequest, out IntPtr found);
  void BuildUpdatedCache(ICatLinkUiaCacheRequest cacheRequest, out ICatLinkUiaElement updatedElement);
  [return: MarshalAs(UnmanagedType.Struct)] object GetCurrentPropertyValue(int propertyId);
  [return: MarshalAs(UnmanagedType.Struct)] object GetCurrentPropertyValueEx(int propertyId, int ignoreDefaultValue);
  [return: MarshalAs(UnmanagedType.Struct)] object GetCachedPropertyValue(int propertyId);
  [return: MarshalAs(UnmanagedType.Struct)] object GetCachedPropertyValueEx(int propertyId, int ignoreDefaultValue);
}

[ComImport, Guid("30CBE57D-D9D0-452A-AB13-7AC5AC4825EE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ICatLinkUia {
  int CompareElements(ICatLinkUiaElement el1, ICatLinkUiaElement el2);
  int CompareRuntimeIds(IntPtr runtimeId1, IntPtr runtimeId2);
  ICatLinkUiaElement GetRootElement();
  ICatLinkUiaElement ElementFromHandle(IntPtr hwnd);
  ICatLinkUiaElement ElementFromPoint(CatLinkPoint pt);
  ICatLinkUiaElement GetFocusedElement();
  ICatLinkUiaElement GetRootElementBuildCache(ICatLinkUiaCacheRequest cacheRequest);
  ICatLinkUiaElement ElementFromHandleBuildCache(IntPtr hwnd, ICatLinkUiaCacheRequest cacheRequest);
  ICatLinkUiaElement ElementFromPointBuildCache(CatLinkPoint pt, ICatLinkUiaCacheRequest cacheRequest);
  ICatLinkUiaElement GetFocusedElementBuildCache(ICatLinkUiaCacheRequest cacheRequest);
  IntPtr CreateTreeWalker(IntPtr pCondition);
  IntPtr ControlViewWalker { get; }
  IntPtr ContentViewWalker { get; }
  IntPtr RawViewWalker { get; }
  IntPtr RawViewCondition { get; }
  IntPtr ControlViewCondition { get; }
  IntPtr ContentViewCondition { get; }
  ICatLinkUiaCacheRequest CreateCacheRequest();
}

[ComImport, Guid("E22AD333-B25F-460C-83D0-0581107395C9")]
public class CatLinkCUIAutomation8 {}

public static class CatLinkInputFocusProbe {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public CatLinkPoint ptScreenPos; }
  [StructLayout(LayoutKind.Sequential)]
  public struct GUITHREADINFO {
    public int cbSize; public int flags; public IntPtr hwndActive; public IntPtr hwndFocus;
    public IntPtr hwndCapture; public IntPtr hwndMenuOwner; public IntPtr hwndMoveSize;
    public IntPtr hwndCaret; public RECT rcCaret;
  }

  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO pci);
  [DllImport("user32.dll")] static extern IntPtr LoadCursor(IntPtr hInstance, int lpCursorName);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(CatLinkPoint pt);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageName(IntPtr hProcess, uint flags, StringBuilder exeName, ref uint size);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  static readonly IntPtr H_ARROW = LoadCursor(IntPtr.Zero, 32512);
  static readonly IntPtr H_IBEAM = LoadCursor(IntPtr.Zero, 32513);

  static ICatLinkUia _uia;
  static ICatLinkUiaCacheRequest _req;

  const int PID_BoundingRectangle = 30001;
  const int PID_ControlType = 30003;
  const int PID_HasKeyboardFocus = 30008;
  const int PID_IsKeyboardFocusable = 30009;
  const int PID_IsEnabled = 30010;
  const int PID_ClassName = 30012;
  const int PID_IsPassword = 30019;
  const int PID_FrameworkId = 30024;
  const int PID_IsTextPatternAvailable = 30040;
  const int PID_IsValuePatternAvailable = 30043;
  const int PID_ValueIsReadOnly = 30046;
  const int PID_LegacyState = 30096;
  const int PID_AriaRole = 30101;
  const int PID_IsTextEditPatternAvailable = 30149;

  const uint GA_ROOT = 2;
  const uint GA_ROOTOWNER = 3;

  struct UiaSnapshot {
    public bool ok;
    public int ct;
    public bool en;
    public bool pw;
    public bool kb;
    public bool hasKbFocus;
    public bool hasVal;
    public bool valRo;
    public bool hasTxt;
    public bool hasTxtEdit;
    public int legState;
    public string uiaClass;
    public string fw;
    public string aria;
    public double[] rect;
  }

  public static void Init() {
    // Align GetCursorInfo().ptScreenPos and UIA BoundingRectangle strictly in physical pixels
    try {
      if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) { SetProcessDPIAware(); }
    } catch {
      try { SetProcessDPIAware(); } catch {}
    }
    try {
      _uia = (ICatLinkUia)(new CatLinkCUIAutomation8());
      _req = _uia.CreateCacheRequest();
      int[] pids = new int[] {
        PID_BoundingRectangle, PID_ControlType, PID_HasKeyboardFocus, PID_IsKeyboardFocusable, PID_IsEnabled, PID_ClassName,
        PID_IsPassword, PID_FrameworkId, PID_IsTextPatternAvailable, PID_IsValuePatternAvailable,
        PID_ValueIsReadOnly, PID_LegacyState, PID_AriaRole, PID_IsTextEditPatternAvailable
      };
      foreach (int p in pids) _req.AddProperty(p);
      _req.AutomationElementMode = 0; // None: cached snapshot only, zero live proxy overhead
    } catch {
      _uia = null;
      _req = null;
    }
  }

  static void ReleaseIfCom(object o) {
    if (o != null && Marshal.IsComObject(o)) {
      try { Marshal.ReleaseComObject(o); } catch {}
    }
  }

  static bool ReadBool(ICatLinkUiaElement el, int pid, bool fallback) {
    object v = null;
    try { v = el.GetCachedPropertyValue(pid); return (v is bool) ? (bool)v : fallback; }
    catch { return fallback; }
    finally { ReleaseIfCom(v); }
  }

  static int ReadInt(ICatLinkUiaElement el, int pid, int fallback) {
    object v = null;
    try { v = el.GetCachedPropertyValue(pid); return (v is int) ? (int)v : fallback; }
    catch { return fallback; }
    finally { ReleaseIfCom(v); }
  }

  static string ReadStr(ICatLinkUiaElement el, int pid) {
    object v = null;
    try { v = el.GetCachedPropertyValue(pid); return v as string ?? ""; }
    catch { return ""; }
    finally { ReleaseIfCom(v); }
  }

  static double[] ReadRect(ICatLinkUiaElement el) {
    object v = null;
    try {
      v = el.GetCachedPropertyValue(PID_BoundingRectangle);
      double[] arr = v as double[];
      if (arr != null && arr.Length == 4) {
        for (int i = 0; i < 4; i++) {
          if (double.IsNaN(arr[i]) || double.IsInfinity(arr[i])) return null;
        }
        return arr;
      }
      return null;
    } catch { return null; }
    finally { ReleaseIfCom(v); }
  }

  static UiaSnapshot ExtractSnapshot(ICatLinkUiaElement el) {
    var snap = new UiaSnapshot();
    snap.valRo = true;
    snap.uiaClass = "";
    snap.fw = "";
    snap.aria = "";
    if (el == null) return snap;
    snap.ok = true;
    snap.ct = ReadInt(el, PID_ControlType, 0);
    snap.en = ReadBool(el, PID_IsEnabled, true);
    snap.pw = ReadBool(el, PID_IsPassword, false);
    snap.kb = ReadBool(el, PID_IsKeyboardFocusable, false);
    snap.hasKbFocus = ReadBool(el, PID_HasKeyboardFocus, false);
    snap.uiaClass = ReadStr(el, PID_ClassName);
    snap.fw = ReadStr(el, PID_FrameworkId);
    snap.hasVal = ReadBool(el, PID_IsValuePatternAvailable, false);
    snap.valRo = ReadBool(el, PID_ValueIsReadOnly, true);
    snap.hasTxt = ReadBool(el, PID_IsTextPatternAvailable, false);
    snap.hasTxtEdit = ReadBool(el, PID_IsTextEditPatternAvailable, false);
    snap.legState = ReadInt(el, PID_LegacyState, 0);
    snap.aria = ReadStr(el, PID_AriaRole);
    snap.rect = ReadRect(el);
    return snap;
  }

  static string GetWinClass(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return "";
    var sb = new StringBuilder(128);
    int n = GetClassName(hwnd, sb, sb.Capacity);
    return n > 0 ? sb.ToString() : "";
  }

  static string GetProcBaseName(uint pid) {
    if (pid == 0) return "";
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return "";
    try {
      var sb = new StringBuilder(260);
      uint sz = (uint)sb.Capacity;
      if (!QueryFullProcessImageName(h, 0, sb, ref sz) || sz == 0) return "";
      string full = sb.ToString();
      int slash = full.LastIndexOf('\\');
      string name = slash >= 0 ? full.Substring(slash + 1) : full;
      if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) name = name.Substring(0, name.Length - 4);
      return name;
    } catch { return ""; }
    finally { CloseHandle(h); }
  }

  static string Esc(string s) {
    if (string.IsNullOrEmpty(s)) return "";
    int maxLen = s.Length > 96 ? 96 : s.Length;
    if (maxLen > 0 && char.IsHighSurrogate(s[maxLen - 1])) maxLen--;
    var sb = new StringBuilder(maxLen + 8);
    for (int i = 0; i < maxLen; i++) {
      char ch = s[i];
      if (char.IsSurrogate(ch)) {
        if (char.IsHighSurrogate(ch) && i + 1 < maxLen && char.IsLowSurrogate(s[i + 1])) {
          sb.Append(ch);
          sb.Append(s[++i]);
        }
        continue;
      }
      if (ch == '\\') sb.Append("\\\\");
      else if (ch == '"') sb.Append("\\\"");
      else if (ch < 0x20 || ch == 0x7f) sb.Append(' ');
      else sb.Append(ch);
    }
    return sb.ToString();
  }

  static string FormatRect(double[] r) {
    if (r == null || r.Length != 4) return "null";
    return string.Format(
      CultureInfo.InvariantCulture,
      "{{\"left\":{0},\"top\":{1},\"width\":{2},\"height\":{3}}}",
      Math.Round(r[0]), Math.Round(r[1]), Math.Round(r[2]), Math.Round(r[3])
    );
  }

  public static string ProbeJson() {
    string cursorKind = "other";
    var ci = new CURSORINFO();
    ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
    bool hasCi = GetCursorInfo(ref ci);
    if (hasCi && (ci.flags & 1) != 0) {
      if (ci.hCursor == H_IBEAM) cursorKind = "ibeam";
      else if (ci.hCursor == H_ARROW) cursorKind = "arrow";
    }

    var gti = new GUITHREADINFO();
    gti.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
    bool hasGti = GetGUIThreadInfo(0, ref gti);
    bool hasCaret = hasGti && gti.hwndCaret != IntPtr.Zero;
    bool caretBlinking = hasGti && (gti.flags & 1) != 0;
    bool caretNonEmpty = hasCaret && ((gti.rcCaret.Right - gti.rcCaret.Left) > 0 || (gti.rcCaret.Bottom - gti.rcCaret.Top) > 0);
    string focusClass = hasGti ? GetWinClass(gti.hwndFocus) : "";
    string activeClass = hasGti ? GetWinClass(gti.hwndActive) : "";
    int focusStyle = (hasGti && gti.hwndFocus != IntPtr.Zero) ? GetWindowLong(gti.hwndFocus, -16) : 0;

    string fgProc = "";
    IntPtr fgRaw = GetForegroundWindow();
    IntPtr fg = (hasGti && gti.hwndActive != IntPtr.Zero) ? gti.hwndActive : fgRaw;
    if (fg != IntPtr.Zero) {
      uint pid;
      GetWindowThreadProcessId(fg, out pid);
      fgProc = GetProcBaseName(pid);
    }

    bool pointInForeground = false;
    if (hasCi && (fg != IntPtr.Zero || fgRaw != IntPtr.Zero)) {
      IntPtr ptHwnd = WindowFromPoint(ci.ptScreenPos);
      if (ptHwnd != IntPtr.Zero) {
        IntPtr ptRoot = GetAncestor(ptHwnd, GA_ROOT);
        IntPtr ptOwner = GetAncestor(ptHwnd, GA_ROOTOWNER);
        if (ptRoot == IntPtr.Zero) ptRoot = ptHwnd;
        if (ptOwner == IntPtr.Zero) ptOwner = ptRoot;

        IntPtr fgRoot = fg != IntPtr.Zero ? GetAncestor(fg, GA_ROOT) : IntPtr.Zero;
        IntPtr fgOwner = fg != IntPtr.Zero ? GetAncestor(fg, GA_ROOTOWNER) : IntPtr.Zero;
        if (fgRoot == IntPtr.Zero) fgRoot = fg;
        if (fgOwner == IntPtr.Zero) fgOwner = fgRoot;

        IntPtr fgRawRoot = fgRaw != IntPtr.Zero ? GetAncestor(fgRaw, GA_ROOT) : IntPtr.Zero;
        IntPtr fgRawOwner = fgRaw != IntPtr.Zero ? GetAncestor(fgRaw, GA_ROOTOWNER) : IntPtr.Zero;
        if (fgRawRoot == IntPtr.Zero) fgRawRoot = fgRaw;
        if (fgRawOwner == IntPtr.Zero) fgRawOwner = fgRawRoot;

        pointInForeground =
          (fg != IntPtr.Zero && (ptHwnd == fg || ptRoot == fgRoot || ptOwner == fgOwner || ptRoot == fgOwner)) ||
          (fgRaw != IntPtr.Zero && (ptHwnd == fgRaw || ptRoot == fgRawRoot || ptOwner == fgRawOwner || ptRoot == fgRawOwner));
      }
    }

    var focusSnap = new UiaSnapshot();
    focusSnap.valRo = true;
    var pointSnap = new UiaSnapshot();
    pointSnap.valRo = true;

    if (_uia != null && _req != null) {
      ICatLinkUiaElement fEl = null;
      try {
        fEl = _uia.GetFocusedElementBuildCache(_req);
        if (fEl != null) focusSnap = ExtractSnapshot(fEl);
      } catch {
        focusSnap.ok = false;
      } finally {
        ReleaseIfCom(fEl);
      }

      if (hasCi) {
        ICatLinkUiaElement pEl = null;
        try {
          pEl = _uia.ElementFromPointBuildCache(ci.ptScreenPos, _req);
          if (pEl != null) pointSnap = ExtractSnapshot(pEl);
        } catch {
          pointSnap.ok = false;
        } finally {
          ReleaseIfCom(pEl);
        }
      }
    }

    string ptrJson = hasCi
      ? ("{\"x\":" + ci.ptScreenPos.X + ",\"y\":" + ci.ptScreenPos.Y + "}")
      : "null";

    return "{"
      + "\"cursor_kind\":\"" + cursorKind + "\","
      + "\"pointer_pos\":" + ptrJson + ","
      + "\"has_caret\":" + (hasCaret ? "true" : "false") + ","
      + "\"caret_blinking\":" + (caretBlinking ? "true" : "false") + ","
      + "\"caret_non_empty\":" + (caretNonEmpty ? "true" : "false") + ","
      + "\"focus_class\":\"" + Esc(focusClass) + "\","
      + "\"active_class\":\"" + Esc(activeClass) + "\","
      + "\"focus_style\":" + focusStyle + ","
      + "\"fg_proc\":\"" + Esc(fgProc) + "\","
      + "\"uia_ok\":" + (focusSnap.ok ? "true" : "false") + ","
      + "\"control_type_id\":" + focusSnap.ct + ","
      + "\"is_enabled\":" + (focusSnap.en ? "true" : "false") + ","
      + "\"is_password\":" + (focusSnap.pw ? "true" : "false") + ","
      + "\"is_kb_focusable\":" + (focusSnap.kb ? "true" : "false") + ","
      + "\"has_kb_focus\":" + (focusSnap.hasKbFocus ? "true" : "false") + ","
      + "\"has_value_pattern\":" + (focusSnap.hasVal ? "true" : "false") + ","
      + "\"value_read_only\":" + (focusSnap.valRo ? "true" : "false") + ","
      + "\"has_text_pattern\":" + (focusSnap.hasTxt ? "true" : "false") + ","
      + "\"has_text_edit_pattern\":" + (focusSnap.hasTxtEdit ? "true" : "false") + ","
      + "\"legacy_state\":" + focusSnap.legState + ","
      + "\"uia_class\":\"" + Esc(focusSnap.uiaClass) + "\","
      + "\"framework_id\":\"" + Esc(focusSnap.fw) + "\","
      + "\"aria_role\":\"" + Esc(focusSnap.aria) + "\","
      + "\"focus_rect\":" + FormatRect(focusSnap.rect) + ","
      + "\"point_in_foreground\":" + (pointInForeground ? "true" : "false") + ","
      + "\"point_uia_ok\":" + (pointSnap.ok ? "true" : "false") + ","
      + "\"point_control_type_id\":" + pointSnap.ct + ","
      + "\"point_is_enabled\":" + (pointSnap.en ? "true" : "false") + ","
      + "\"point_is_password\":" + (pointSnap.pw ? "true" : "false") + ","
      + "\"point_is_kb_focusable\":" + (pointSnap.kb ? "true" : "false") + ","
      + "\"point_has_kb_focus\":" + (pointSnap.hasKbFocus ? "true" : "false") + ","
      + "\"point_has_value_pattern\":" + (pointSnap.hasVal ? "true" : "false") + ","
      + "\"point_value_read_only\":" + (pointSnap.valRo ? "true" : "false") + ","
      + "\"point_has_text_pattern\":" + (pointSnap.hasTxt ? "true" : "false") + ","
      + "\"point_has_text_edit_pattern\":" + (pointSnap.hasTxtEdit ? "true" : "false") + ","
      + "\"point_legacy_state\":" + pointSnap.legState + ","
      + "\"point_uia_class\":\"" + Esc(pointSnap.uiaClass) + "\","
      + "\"point_aria_role\":\"" + Esc(pointSnap.aria) + "\""
      + "}";
  }
}
`;

function buildFocusProbePsScript() {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "Add-Type -TypeDefinition @'",
    FOCUS_PROBE_CSHARP.trim(),
    "'@",
    "[CatLinkInputFocusProbe]::Init()",
    "[Console]::Out.WriteLine('READY')",
    "[Console]::Out.Flush()",
    "while ($null -ne ($line = [Console]::In.ReadLine())) {",
    "  if ($line -eq 'EXIT') { break }",
    "  [Console]::Out.WriteLine([CatLinkInputFocusProbe]::ProbeJson())",
    "  [Console]::Out.Flush()",
    "}",
  ].join("\n");
}

function normalizeCursorKind(raw) {
  const s = String(raw ?? "").toLowerCase();
  if (s === "ibeam" || s === "arrow") return s;
  return "other";
}

function normalizeRect(raw) {
  if (!raw || typeof raw !== "object") return null;
  const left = Number(raw.left);
  const top = Number(raw.top);
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (![left, top, width, height].every(Number.isFinite)) return null;
  if (width <= 0 || height <= 0) return null;
  return { left, top, width, height };
}

function normalizePoint(raw) {
  if (!raw || typeof raw !== "object") return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function classifyUiaElement({
  controlType,
  isEnabled,
  isPassword,
  isKeyboardFocusable = true,
  hasKeyboardFocus = false,
  uiaClass = "",
  hasValuePattern,
  valueReadOnly,
  hasTextPattern,
  hasTextEditPattern,
  legacyReadOnly,
  ariaRole,
  isTerminalWindow,
  hasCaret,
  caretBlinking,
  caretNonEmpty,
  cursorKind,
  allowCaretSignals,
}) {
  if (!isEnabled) return { editable: false, reason: "uia_disabled" };
  if (hasValuePattern && valueReadOnly) return { editable: false, reason: "uia_value_readonly" };
  if (NON_EDITABLE_CONTROL_TYPES.has(controlType)) return { editable: false, reason: "uia_non_editable_control" };
  if (isPassword) return { editable: true, reason: "uia_password" };
  const lowerUiaClass = String(uiaClass ?? "").trim().toLowerCase();
  if (controlType === "Edit") {
    // Windows Explorer DirectUI list-view filename/property cells expose ControlType=Edit + ClassName="UIProperty"
    // with ValuePattern.IsReadOnly=false even outside F2 rename mode (IsKeyboardFocusable=false, HasKeyboardFocus=false).
    if (lowerUiaClass === "uiproperty" && !hasKeyboardFocus) {
      return { editable: false, reason: "uia_explorer_property_cell" };
    }
    if (isKeyboardFocusable === false && !hasKeyboardFocus) {
      return { editable: false, reason: "uia_edit_not_focusable" };
    }
    if (legacyReadOnly && !hasTextEditPattern && !(hasValuePattern && !valueReadOnly)) {
      return { editable: false, reason: "uia_edit_readonly" };
    }
    return { editable: true, reason: "uia_edit" };
  }
  if (hasTextEditPattern && !legacyReadOnly && controlType !== "Text") {
    return { editable: true, reason: "uia_text_edit_pattern" };
  }
  if (EDITABLE_ARIA_ROLES.has(ariaRole) && !legacyReadOnly) {
    return { editable: true, reason: "uia_aria_textbox" };
  }
  if (controlType === "ComboBox") {
    if (hasValuePattern && !valueReadOnly && (hasTextPattern || (allowCaretSignals && hasCaret)) && !legacyReadOnly) {
      return { editable: true, reason: "uia_editable_combobox" };
    }
    return { editable: false, reason: "uia_readonly_combobox" };
  }
  if (isTerminalWindow) {
    return { editable: true, reason: "terminal_input" };
  }
  if (controlType === "Document") {
    if (hasValuePattern && !valueReadOnly && !legacyReadOnly) {
      return { editable: true, reason: "uia_document_writable" };
    }
    if (allowCaretSignals && hasCaret && caretBlinking && caretNonEmpty && !legacyReadOnly) {
      return { editable: true, reason: "uia_document_caret" };
    }
    return { editable: false, reason: "uia_document_readonly" };
  }
  if (
    hasValuePattern &&
    !valueReadOnly &&
    !legacyReadOnly &&
    (isKeyboardFocusable !== false || hasKeyboardFocus) &&
    (hasTextPattern || (allowCaretSignals && hasCaret) || cursorKind === "ibeam")
  ) {
    return { editable: true, reason: "uia_writable_custom" };
  }
  if (allowCaretSignals && hasCaret && caretBlinking && caretNonEmpty && !legacyReadOnly && controlType !== "Text") {
    return { editable: true, reason: "win32_caret_blinking" };
  }
  return { editable: false, reason: "uia_not_editable" };
}

/**
 * Pure deterministic classifier turning raw Win32 + UIA3 focus & pointer signals into an
 * editable-input decision with strict anti-false-positive read-only and pointer-hit guards.
 */
export function evaluateInputFocus(raw, { requirePointerHit = false, pointerTolerancePx = DEFAULT_POINTER_TOLERANCE_PX } = {}) {
  const s = raw && typeof raw === "object" ? raw : {};
  const cursorKind = normalizeCursorKind(s.cursor_kind);
  const pointerPos = normalizePoint(s.pointer_pos);
  const focusRect = normalizeRect(s.focus_rect);
  const hasCaret = Boolean(s.has_caret);
  const caretBlinking = Boolean(s.caret_blinking);
  const caretNonEmpty = s.caret_non_empty !== undefined ? Boolean(s.caret_non_empty) : hasCaret;
  const focusClass = String(s.focus_class ?? "").trim();
  const activeClass = String(s.active_class ?? "").trim();
  const focusStyle = Number(s.focus_style ?? 0) || 0;
  const fgProc = String(s.fg_proc ?? "").trim().toLowerCase();

  const uiaOk = Boolean(s.uia_ok);
  const controlTypeId = Number(s.control_type_id ?? 0) || 0;
  const controlType =
    typeof s.control_type === "string" && s.control_type.trim()
      ? s.control_type.trim()
      : UIA_CONTROL_TYPE_NAMES[controlTypeId] ?? "Unknown";
  const isEnabled = uiaOk ? s.is_enabled !== false : true;
  const isPassword = Boolean(s.is_password);
  const isKeyboardFocusable = typeof s.is_kb_focusable === "boolean" ? s.is_kb_focusable : true;
  const hasKeyboardFocus = typeof s.has_kb_focus === "boolean" ? s.has_kb_focus : null;
  const hasValuePattern = Boolean(s.has_value_pattern);
  const valueReadOnly = s.value_read_only !== false;
  const hasTextPattern = Boolean(s.has_text_pattern);
  const hasTextEditPattern = Boolean(s.has_text_edit_pattern);
  const legacyState = Number(s.legacy_state ?? 0) || 0;
  const legacyReadOnly = uiaOk && (legacyState & STATE_SYSTEM_READONLY) !== 0;
  const uiaClass = String(s.uia_class ?? "").trim();
  const ariaRole = String(s.aria_role ?? "").trim().toLowerCase();

  const win32EditReadOnly = WIN32_EDIT_CLASS_RE.test(focusClass) && (focusStyle & ES_READONLY) !== 0;
  const isTerminalWindow =
    TERMINAL_PROCESS_NAMES.has(fgProc) ||
    TERMINAL_CLASS_RE.test(focusClass) ||
    TERMINAL_CLASS_RE.test(activeClass) ||
    TERMINAL_CLASS_RE.test(uiaClass);

  // Evaluate element directly under pointer (when available)
  const pointInForeground = typeof s.point_in_foreground === "boolean" ? s.point_in_foreground : null;
  const pointUiaOk = Boolean(s.point_uia_ok);
  const pointIsKeyboardFocusable = typeof s.point_is_kb_focusable === "boolean" ? s.point_is_kb_focusable : true;
  const pointHasKeyboardFocus = typeof s.point_has_kb_focus === "boolean" ? s.point_has_kb_focus : null;
  const pointControlTypeId = Number(s.point_control_type_id ?? 0) || 0;
  const pointControlType =
    typeof s.point_control_type === "string" && s.point_control_type.trim()
      ? s.point_control_type.trim()
      : pointUiaOk
        ? UIA_CONTROL_TYPE_NAMES[pointControlTypeId] ?? "Unknown"
        : null;
  let pointEditable = typeof s.point_editable === "boolean" ? s.point_editable : null;
  let pointReason = null;
  if (pointEditable === null && pointUiaOk) {
    const pUiaClass = String(s.point_uia_class ?? "").trim();
    const pIsTerminal = TERMINAL_CLASS_RE.test(pUiaClass) || (TERMINAL_PROCESS_NAMES.has(fgProc) && !NON_EDITABLE_CONTROL_TYPES.has(pointControlType));
    const pRes = classifyUiaElement({
      controlType: pointControlType || "Unknown",
      isEnabled: s.point_is_enabled !== false,
      isPassword: Boolean(s.point_is_password),
      isKeyboardFocusable: pointIsKeyboardFocusable,
      hasKeyboardFocus: pointHasKeyboardFocus === true,
      uiaClass: pUiaClass,
      hasValuePattern: Boolean(s.point_has_value_pattern),
      valueReadOnly: s.point_value_read_only !== false,
      hasTextPattern: Boolean(s.point_has_text_pattern),
      hasTextEditPattern: Boolean(s.point_has_text_edit_pattern),
      legacyReadOnly: ((Number(s.point_legacy_state ?? 0) || 0) & STATE_SYSTEM_READONLY) !== 0,
      ariaRole: String(s.point_aria_role ?? "").trim().toLowerCase(),
      isTerminalWindow: pIsTerminal,
      hasCaret: false,
      caretBlinking: false,
      caretNonEmpty: false,
      cursorKind,
      allowCaretSignals: false,
    });
    pointEditable = pRes.editable;
    pointReason = pRes.reason;
  }

  // Degenerate <=2px hidden proxy rects (e.g. Monaco/xterm hidden <textarea>) are NOT meaningful visual click bounds
  const hasVisualFocusRect = Boolean(focusRect && focusRect.width > 2 && focusRect.height > 2);
  const tol = Math.max(0, Math.min(64, Number.isFinite(Number(pointerTolerancePx)) ? Number(pointerTolerancePx) : DEFAULT_POINTER_TOLERANCE_PX));
  let pointerInFocusRect = null;
  if (typeof s.pointer_in_focus_rect === "boolean") {
    pointerInFocusRect = s.pointer_in_focus_rect;
  } else if (hasVisualFocusRect && pointerPos) {
    pointerInFocusRect =
      pointerPos.x >= focusRect.left - tol &&
      pointerPos.x <= focusRect.left + focusRect.width + tol &&
      pointerPos.y >= focusRect.top - tol &&
      pointerPos.y <= focusRect.top + focusRect.height + tol;
  }

  const buildOut = (editable, reason) => ({
    editable,
    cursor_kind: cursorKind,
    control_type: controlType,
    reason,
    has_caret: hasCaret,
    caret_blinking: caretBlinking,
    pointer_in_focus_rect: pointerInFocusRect,
    point_editable: pointEditable,
    ...(pointInForeground !== null ? { point_in_foreground: pointInForeground } : {}),
    focus_rect: focusRect,
    ...(pointerPos ? { pointer_pos: pointerPos } : {}),
    ...(pointControlType ? { point_control_type: pointControlType } : {}),
  });

  // Step 1: Evaluate global focused element (with hard read-only vetoes)
  let baseEditable = false;
  let baseReason = "no_editable_focus";
  if (win32EditReadOnly) {
    baseEditable = false;
    baseReason = "win32_edit_readonly";
  } else if (uiaOk) {
    const fRes = classifyUiaElement({
      controlType,
      isEnabled,
      isPassword,
      isKeyboardFocusable,
      hasKeyboardFocus: hasKeyboardFocus === true,
      uiaClass,
      hasValuePattern,
      valueReadOnly,
      hasTextPattern,
      hasTextEditPattern,
      legacyReadOnly,
      ariaRole,
      isTerminalWindow,
      hasCaret,
      caretBlinking,
      caretNonEmpty,
      cursorKind,
      allowCaretSignals: true,
    });
    baseEditable = fRes.editable;
    baseReason = fRes.reason;
  } else if (isTerminalWindow) {
    baseEditable = true;
    baseReason = "terminal_fallback";
  } else if (hasCaret && caretBlinking && caretNonEmpty) {
    baseEditable = true;
    baseReason = "win32_caret_fallback";
  }

  // Step 2: Optional pointer-hit guard (suppresses stale focus popups when clicking non-input areas like chat body/images)
  if (requirePointerHit) {
    if (baseEditable) {
      if (pointerInFocusRect === false) {
        if (pointEditable === true && pointInForeground !== false) {
          return buildOut(true, "point_editable_hit");
        }
        return buildOut(false, pointInForeground === false ? "pointer_not_in_foreground" : "pointer_outside_focus_rect");
      }
      // Even with a degenerate hidden proxy rect (e.g. 1x1 Monaco textarea), block explicit clicks on non-editable chrome
      if (pointerInFocusRect === null && pointEditable === false && pointControlType && NON_EDITABLE_CONTROL_TYPES.has(pointControlType)) {
        return buildOut(false, "pointer_on_non_editable");
      }
    } else if (pointEditable === true && pointReason !== "uia_not_editable") {
      // Never pop keyboard for an editable control in a background (non-foreground) window
      if (pointInForeground === false) {
        return buildOut(false, "pointer_not_in_foreground");
      }
      // In Windows Explorer (native Win32/DirectUI synchronous focus) or when keyboard focus is explicitly settled
      // on a concrete non-editable control (e.g. ListItem/TreeItem/Button after opening a folder), do NOT override
      // baseEditable=false via an unfocused element that merely happened to appear under the pointer (e.g. SearchEditBox).
      const focusSettledOnNonEditable =
        uiaOk && NON_EDITABLE_CONTROL_TYPES.has(controlType) && hasKeyboardFocus === true;
      if (pointHasKeyboardFocus === false && (fgProc === "explorer" || focusSettledOnNonEditable)) {
        return buildOut(false, "pointer_unfocused_in_non_editable");
      }
      // User clicked directly onto an editable input whose focus transition is still settling
      return buildOut(true, "point_editable_hit");
    }
  }

  return buildOut(baseEditable, baseReason);
}

/**
 * Lazy on-demand persistent Windows focus probe using CUIAutomation8 + CacheRequest
 * (~3-5 ms warm query latency including bounding rect + point element, 0 MiB idle footprint).
 */
export class WindowsInputFocusProbe {
  #idleExitMs;
  #warmTimeoutMs;
  #coldTimeoutMs;

  #child = null;
  #rl = null;
  #ready = false;
  #readyPromise = null;
  #pendingWaiter = null;
  #inflightRawQuery = null;
  #idleTimer = null;
  #consecutiveCrashes = 0;
  #cooldownUntilMs = 0;
  #closed = false;

  constructor({
    idleExitMs = DEFAULT_IDLE_EXIT_MS,
    warmTimeoutMs = DEFAULT_WARM_TIMEOUT_MS,
    coldTimeoutMs = DEFAULT_COLD_TIMEOUT_MS,
  } = {}) {
    this.#idleExitMs = Math.max(2_000, Number(idleExitMs) || DEFAULT_IDLE_EXIT_MS);
    this.#warmTimeoutMs = Math.max(100, Number(warmTimeoutMs) || DEFAULT_WARM_TIMEOUT_MS);
    this.#coldTimeoutMs = Math.max(500, Number(coldTimeoutMs) || DEFAULT_COLD_TIMEOUT_MS);
  }

  resetForStart() {
    this.#closed = false;
    this.#consecutiveCrashes = 0;
    this.#cooldownUntilMs = 0;
  }

  #buildMinimalEnv() {
    const allow = ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "ComSpec", "TEMP", "TMP"];
    const env = {};
    for (const k of allow) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    return env;
  }

  #armIdleTimer() {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      this.stop();
    }, this.#idleExitMs);
    this.#idleTimer.unref?.();
  }

  #destroyChild(reasonErr = null, { countCrash = false } = {}) {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
    const child = this.#child;
    const rl = this.#rl;
    const waiter = this.#pendingWaiter;
    this.#child = null;
    this.#rl = null;
    this.#ready = false;
    this.#readyPromise = null;
    this.#pendingWaiter = null;

    if (rl) {
      try { rl.close(); } catch {}
    }
    if (child) {
      try { child.stdin?.end(); } catch {}
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(); } catch {}
      }
    }
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(reasonErr ?? new Error("Focus probe terminated"));
    }
    if (countCrash) {
      this.#consecutiveCrashes += 1;
      if (this.#consecutiveCrashes >= MAX_CONSECUTIVE_CRASHES) {
        this.#cooldownUntilMs = Date.now() + CRASH_COOLDOWN_MS;
      }
    }
  }

  #ensureStarted() {
    if (process.platform !== "win32" || this.#closed) {
      return Promise.reject(new Error("Focus probe unavailable"));
    }
    if (Date.now() < this.#cooldownUntilMs) {
      return Promise.reject(new Error("Focus probe in crash cooldown"));
    }
    if (this.#ready && this.#child && this.#child.exitCode === null) {
      return Promise.resolve();
    }
    if (this.#readyPromise) {
      return this.#readyPromise;
    }

    this.#destroyChild();
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", buildFocusProbePsScript()],
      {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        env: this.#buildMinimalEnv(),
      }
    );
    this.#child = child;
    child.stdin?.on("error", () => {});

    const rl = readline.createInterface({ input: child.stdout });
    this.#rl = rl;

    const readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (this.#child === child) {
          this.#destroyChild(new Error("Focus probe startup timeout"), { countCrash: true });
        }
        reject(new Error("Focus probe startup timeout"));
      }, this.#coldTimeoutMs);
      timer.unref?.();

      const failReady = (err, countCrash = true) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.#child === child) {
          this.#destroyChild(err, { countCrash });
        }
        reject(err);
      };

      rl.on("line", (line) => {
        if (this.#child !== child) return;
        const trimmed = String(line ?? "").trim();
        if (!settled) {
          if (trimmed === "READY") {
            settled = true;
            clearTimeout(timer);
            this.#ready = true;
            this.#consecutiveCrashes = 0;
            this.#armIdleTimer();
            resolve();
          }
          return;
        }
        if (this.#pendingWaiter) {
          const w = this.#pendingWaiter;
          this.#pendingWaiter = null;
          clearTimeout(w.timer);
          w.resolve(trimmed);
        }
      });

      child.once("error", () => failReady(new Error("Failed to launch focus probe"), true));
      child.once("exit", () => {
        if (!settled) {
          failReady(new Error("Focus probe exited before ready"), !this.#closed);
        } else if (this.#child === child) {
          this.#destroyChild(new Error("Focus probe exited unexpectedly"), { countCrash: !this.#closed });
        }
      });
    });

    this.#readyPromise = readyPromise;
    return readyPromise;
  }

  warmup() {
    if (process.platform !== "win32" || this.#closed) return;
    void this.#ensureStarted().catch(() => {});
  }

  async #sampleRaw() {
    if (this.#inflightRawQuery) {
      return await this.#inflightRawQuery;
    }
    this.#inflightRawQuery = (async () => {
      try {
        const wasReady = this.#ready;
        await this.#ensureStarted();
        if (this.#closed || !this.#child || this.#child.exitCode !== null) {
          throw new Error("Focus probe closed");
        }
        const timeoutMs = wasReady ? this.#warmTimeoutMs : Math.max(this.#warmTimeoutMs, 1_200);
        const line = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (this.#pendingWaiter) {
              this.#pendingWaiter = null;
            }
            this.#destroyChild(new Error("Focus probe query timeout"), { countCrash: true });
            reject(new Error("Focus probe query timeout"));
          }, timeoutMs);
          timer.unref?.();
          this.#pendingWaiter = { resolve, reject, timer };
          try {
            this.#child.stdin.write("Q\n", "utf8");
          } catch (err) {
            clearTimeout(timer);
            this.#pendingWaiter = null;
            this.#destroyChild(err, { countCrash: true });
            reject(err);
          }
        });
        this.#armIdleTimer();
        return { ok: true, raw: JSON.parse(line) };
      } catch {
        return { ok: false, raw: null };
      } finally {
        this.#inflightRawQuery = null;
      }
    })();
    return await this.#inflightRawQuery;
  }

  async query(options = {}) {
    const startMs = Date.now();
    if (process.platform !== "win32" || this.#closed) {
      return {
        editable: false,
        cursor_kind: "other",
        control_type: "Unknown",
        reason: "unsupported_platform",
        has_caret: false,
        caret_blinking: false,
        pointer_in_focus_rect: null,
        point_editable: null,
        focus_rect: null,
        elapsed_ms: 0,
      };
    }

    const sampled = await this.#sampleRaw();
    if (!sampled.ok || !sampled.raw) {
      return {
        editable: false,
        cursor_kind: "other",
        control_type: "Unknown",
        reason: "probe_degraded",
        has_caret: false,
        caret_blinking: false,
        pointer_in_focus_rect: null,
        point_editable: null,
        focus_rect: null,
        degraded: true,
        elapsed_ms: Math.max(0, Date.now() - startMs),
      };
    }

    const evaluated = evaluateInputFocus(sampled.raw, options);
    return {
      ...evaluated,
      elapsed_ms: Math.max(0, Date.now() - startMs),
    };
  }

  stop() {
    if (this.#child && this.#ready && this.#child.exitCode === null) {
      try { this.#child.stdin?.write("EXIT\n", "utf8"); } catch {}
    }
    this.#destroyChild(new Error("Focus probe stopped"), { countCrash: false });
  }

  close() {
    this.#closed = true;
    this.stop();
  }
}
