import { spawn } from "node:child_process";
import readline from "node:readline";

const DEFAULT_IDLE_EXIT_MS = 90_000;
const DEFAULT_WARM_TIMEOUT_MS = 450;
const DEFAULT_COLD_TIMEOUT_MS = 2_500;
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
using System.Runtime.InteropServices;
using System.Text;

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
  ICatLinkUiaElement ElementFromPoint(long pt);
  ICatLinkUiaElement GetFocusedElement();
  ICatLinkUiaElement GetRootElementBuildCache(ICatLinkUiaCacheRequest cacheRequest);
  ICatLinkUiaElement ElementFromHandleBuildCache(IntPtr hwnd, ICatLinkUiaCacheRequest cacheRequest);
  ICatLinkUiaElement ElementFromPointBuildCache(long pt, ICatLinkUiaCacheRequest cacheRequest);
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
  public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public POINT ptScreenPos; }
  [StructLayout(LayoutKind.Sequential)]
  public struct GUITHREADINFO {
    public int cbSize; public int flags; public IntPtr hwndActive; public IntPtr hwndFocus;
    public IntPtr hwndCapture; public IntPtr hwndMenuOwner; public IntPtr hwndMoveSize;
    public IntPtr hwndCaret; public RECT rcCaret;
  }

  [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO pci);
  [DllImport("user32.dll")] static extern IntPtr LoadCursor(IntPtr hInstance, int lpCursorName);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageName(IntPtr hProcess, uint flags, StringBuilder exeName, ref uint size);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  static readonly IntPtr H_ARROW = LoadCursor(IntPtr.Zero, 32512);
  static readonly IntPtr H_IBEAM = LoadCursor(IntPtr.Zero, 32513);

  static ICatLinkUia _uia;
  static ICatLinkUiaCacheRequest _req;

  const int PID_ControlType = 30003;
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

  public static void Init() {
    try {
      _uia = (ICatLinkUia)(new CatLinkCUIAutomation8());
      _req = _uia.CreateCacheRequest();
      int[] pids = new int[] {
        PID_ControlType, PID_IsKeyboardFocusable, PID_IsEnabled, PID_ClassName,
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

  public static string ProbeJson() {
    string cursorKind = "other";
    var ci = new CURSORINFO();
    ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
    if (GetCursorInfo(ref ci) && (ci.flags & 1) != 0) {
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
    IntPtr fg = (hasGti && gti.hwndActive != IntPtr.Zero) ? gti.hwndActive : GetForegroundWindow();
    if (fg != IntPtr.Zero) {
      uint pid;
      GetWindowThreadProcessId(fg, out pid);
      fgProc = GetProcBaseName(pid);
    }

    bool uiaOk = false;
    int ct = 0; bool en = false; bool pw = false; bool kb = false;
    bool hasVal = false; bool valRo = true; bool hasTxt = false; bool hasTxtEdit = false;
    int legState = 0;
    string uiaClass = "", fw = "", aria = "";

    if (_uia != null && _req != null) {
      ICatLinkUiaElement el = null;
      try {
        el = _uia.GetFocusedElementBuildCache(_req);
        if (el != null) {
          uiaOk = true;
          ct = ReadInt(el, PID_ControlType, 0);
          en = ReadBool(el, PID_IsEnabled, true);
          pw = ReadBool(el, PID_IsPassword, false);
          kb = ReadBool(el, PID_IsKeyboardFocusable, false);
          uiaClass = ReadStr(el, PID_ClassName);
          fw = ReadStr(el, PID_FrameworkId);
          hasVal = ReadBool(el, PID_IsValuePatternAvailable, false);
          valRo = ReadBool(el, PID_ValueIsReadOnly, true);
          hasTxt = ReadBool(el, PID_IsTextPatternAvailable, false);
          hasTxtEdit = ReadBool(el, PID_IsTextEditPatternAvailable, false);
          legState = ReadInt(el, PID_LegacyState, 0);
          aria = ReadStr(el, PID_AriaRole);
        }
      } catch {
        uiaOk = false;
      } finally {
        ReleaseIfCom(el);
      }
    }

    return "{"
      + "\"cursor_kind\":\"" + cursorKind + "\","
      + "\"has_caret\":" + (hasCaret ? "true" : "false") + ","
      + "\"caret_blinking\":" + (caretBlinking ? "true" : "false") + ","
      + "\"caret_non_empty\":" + (caretNonEmpty ? "true" : "false") + ","
      + "\"focus_class\":\"" + Esc(focusClass) + "\","
      + "\"active_class\":\"" + Esc(activeClass) + "\","
      + "\"focus_style\":" + focusStyle + ","
      + "\"fg_proc\":\"" + Esc(fgProc) + "\","
      + "\"uia_ok\":" + (uiaOk ? "true" : "false") + ","
      + "\"control_type_id\":" + ct + ","
      + "\"is_enabled\":" + (en ? "true" : "false") + ","
      + "\"is_password\":" + (pw ? "true" : "false") + ","
      + "\"is_kb_focusable\":" + (kb ? "true" : "false") + ","
      + "\"has_value_pattern\":" + (hasVal ? "true" : "false") + ","
      + "\"value_read_only\":" + (valRo ? "true" : "false") + ","
      + "\"has_text_pattern\":" + (hasTxt ? "true" : "false") + ","
      + "\"has_text_edit_pattern\":" + (hasTxtEdit ? "true" : "false") + ","
      + "\"legacy_state\":" + legState + ","
      + "\"uia_class\":\"" + Esc(uiaClass) + "\","
      + "\"framework_id\":\"" + Esc(fw) + "\","
      + "\"aria_role\":\"" + Esc(aria) + "\""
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

/**
 * Pure deterministic classifier turning raw Win32 + UIA3 focus signals into an
 * editable-input decision with strict anti-false-positive read-only guards.
 */
export function evaluateInputFocus(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const cursorKind = normalizeCursorKind(s.cursor_kind);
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

  const out = (editable, reason) => ({
    editable,
    cursor_kind: cursorKind,
    control_type: controlType,
    reason,
    has_caret: hasCaret,
    caret_blinking: caretBlinking,
  });

  // 1. Hard read-only & disabled vetoes (prevent spurious keyboard popups on read-only views)
  if (uiaOk && !isEnabled) {
    return out(false, "uia_disabled");
  }
  if (win32EditReadOnly) {
    return out(false, "win32_edit_readonly");
  }
  if (uiaOk && hasValuePattern && valueReadOnly) {
    return out(false, "uia_value_readonly");
  }
  if (uiaOk && NON_EDITABLE_CONTROL_TYPES.has(controlType)) {
    return out(false, "uia_non_editable_control");
  }

  // 2. Strong UIA editable signals
  if (uiaOk) {
    if (isPassword) {
      return out(true, "uia_password");
    }
    if (controlType === "Edit") {
      if (legacyReadOnly && !hasTextEditPattern && !(hasValuePattern && !valueReadOnly)) {
        return out(false, "uia_edit_readonly");
      }
      return out(true, "uia_edit");
    }
    if (hasTextEditPattern && !legacyReadOnly && controlType !== "Text") {
      return out(true, "uia_text_edit_pattern");
    }
    if (EDITABLE_ARIA_ROLES.has(ariaRole) && !legacyReadOnly) {
      return out(true, "uia_aria_textbox");
    }
    if (controlType === "ComboBox") {
      if (hasValuePattern && !valueReadOnly && (hasTextPattern || hasCaret) && !legacyReadOnly) {
        return out(true, "uia_editable_combobox");
      }
      return out(false, "uia_readonly_combobox");
    }
    if (isTerminalWindow) {
      return out(true, "terminal_input");
    }
    if (controlType === "Document") {
      if (hasValuePattern && !valueReadOnly && !legacyReadOnly) {
        return out(true, "uia_document_writable");
      }
      if (hasCaret && caretBlinking && caretNonEmpty && !legacyReadOnly) {
        return out(true, "uia_document_caret");
      }
      return out(false, "uia_document_readonly");
    }
    // Custom / Group / Pane / DataItem (e.g. Electron / Qt / custom chat inputs)
    if (
      hasValuePattern &&
      !valueReadOnly &&
      !legacyReadOnly &&
      (hasTextPattern || hasCaret || cursorKind === "ibeam")
    ) {
      return out(true, "uia_writable_custom");
    }
    if (hasCaret && caretBlinking && caretNonEmpty && !legacyReadOnly && controlType !== "Text") {
      return out(true, "win32_caret_blinking");
    }
    return out(false, "uia_not_editable");
  }

  // 3. Fallback when UIA is unavailable (e.g. elevated window or transient COM error)
  if (isTerminalWindow) {
    return out(true, "terminal_fallback");
  }
  if (hasCaret && caretBlinking && caretNonEmpty) {
    return out(true, "win32_caret_fallback");
  }
  // Never trigger keyboard solely from IDC_IBEAM without focus/caret evidence (avoids read-only web text)
  return out(false, "no_editable_focus");
}

/**
 * Lazy on-demand persistent Windows focus probe using CUIAutomation8 + CacheRequest
 * (~1-2 ms warm query latency, 0 MiB idle footprint via auto idle shutdown).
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
  #inflightQuery = null;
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

  async query() {
    const startMs = Date.now();
    if (process.platform !== "win32" || this.#closed) {
      return {
        editable: false,
        cursor_kind: "other",
        control_type: "Unknown",
        reason: "unsupported_platform",
        has_caret: false,
        caret_blinking: false,
        elapsed_ms: 0,
      };
    }
    if (this.#inflightQuery) {
      return await this.#inflightQuery;
    }

    this.#inflightQuery = (async () => {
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
        const raw = JSON.parse(line);
        const evaluated = evaluateInputFocus(raw);
        return {
          ...evaluated,
          elapsed_ms: Math.max(0, Date.now() - startMs),
        };
      } catch {
        return {
          editable: false,
          cursor_kind: "other",
          control_type: "Unknown",
          reason: "probe_degraded",
          has_caret: false,
          caret_blinking: false,
          degraded: true,
          elapsed_ms: Math.max(0, Date.now() - startMs),
        };
      } finally {
        this.#inflightQuery = null;
      }
    })();

    return await this.#inflightQuery;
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
