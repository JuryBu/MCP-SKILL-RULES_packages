from __future__ import annotations

import ctypes
import json
import os
import shutil
import signal
import subprocess
import threading
from contextlib import suppress
from pathlib import Path
from typing import Any


class BridgeError(RuntimeError):
    def __init__(self, code: str, *, request_sent: bool, permanent: bool = False) -> None:
        super().__init__(code)
        self.code = code
        self.request_sent = request_sent
        self.permanent = permanent


class _WindowsJob:
    def __init__(self) -> None:
        from ctypes import wintypes

        class BasicLimit(ctypes.Structure):
            _fields_ = [
                ("process_time", ctypes.c_longlong), ("job_time", ctypes.c_longlong),
                ("flags", wintypes.DWORD), ("minimum_working_set", ctypes.c_size_t),
                ("maximum_working_set", ctypes.c_size_t), ("active_processes", wintypes.DWORD),
                ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
                ("scheduling", wintypes.DWORD),
            ]

        class ExtendedLimit(ctypes.Structure):
            _fields_ = [
                ("basic", BasicLimit), ("counters", ctypes.c_ulonglong * 6),
                ("process_memory", ctypes.c_size_t), ("job_memory", ctypes.c_size_t),
                ("peak_process_memory", ctypes.c_size_t), ("peak_job_memory", ctypes.c_size_t),
            ]

        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        self.kernel.CreateJobObjectW.restype = wintypes.HANDLE
        self.kernel.SetInformationJobObject.argtypes = [
            wintypes.HANDLE, wintypes.INT, ctypes.c_void_p, wintypes.DWORD,
        ]
        self.kernel.SetInformationJobObject.restype = wintypes.BOOL
        self.kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        self.kernel.AssignProcessToJobObject.restype = wintypes.BOOL
        self.kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        self.kernel.OpenProcess.restype = wintypes.HANDLE
        self.kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        self.kernel.CloseHandle.restype = wintypes.BOOL
        self.handle = self.kernel.CreateJobObjectW(None, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        limits = ExtendedLimit()
        limits.basic.flags = 0x2000
        if not self.kernel.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            error = ctypes.get_last_error()
            self.close()
            raise ctypes.WinError(error)

    def attach(self, pid: int) -> None:
        process = self.kernel.OpenProcess(0x101, False, pid)
        if not process:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if not self.kernel.AssignProcessToJobObject(self.handle, process):
                raise ctypes.WinError(ctypes.get_last_error())
        finally:
            self.kernel.CloseHandle(process)

    def close(self) -> None:
        if self.handle:
            self.kernel.CloseHandle(self.handle)
            self.handle = None


def _child_environment() -> dict[str, str]:
    allowed = {
        "systemroot", "windir", "path", "pathext", "localappdata", "appdata",
        "userprofile", "homedrive", "homepath", "home", "tmp", "temp",
    }
    return {name: value for name, value in os.environ.items() if name.lower() in allowed}


def _clean_process_group(process: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def _stop_process_tree(process: subprocess.Popen[bytes] | None, job: _WindowsJob | None) -> None:
    if job is not None:
        with suppress(OSError):
            job.close()
    elif process is not None:
        with suppress(OSError):
            _clean_process_group(process)
    if process is not None:
        with suppress(OSError):
            process.kill()


def _close_process_pipes(process: subprocess.Popen[bytes]) -> None:
    for pipe in (process.stdin, process.stdout, process.stderr):
        if pipe is not None:
            with suppress(OSError, ValueError):
                pipe.close()


class AntigravityBridgeClient:
    def __init__(
        self, *, entry: Path | None = None, node_exe: str | None = None, timeout_ms: int = 8000
    ) -> None:
        if type(timeout_ms) is not int or not 500 <= timeout_ms <= 25000:
            raise ValueError("bridge timeout_ms must be an integer from 500 to 25000")
        self.entry = entry or Path(__file__).with_name("antigravity_bridge") / "antigravity-wake-bridge.mjs"
        self.node_exe = (
            node_exe or os.environ.get("WECHAT_DOCS_MCP_NODE_EXE")
            or os.environ.get("CODEX_TOOLKIT_NODE_EXE") or "node"
        )
        self.timeout_ms = timeout_ms
        self._lock = threading.Lock()
        self._closed = False
        self._processes: dict[subprocess.Popen[bytes], _WindowsJob | None] = {}

    def _resolve_node(self) -> str:
        node = shutil.which(self.node_exe)
        if node is None or not self.entry.is_file():
            raise BridgeError("ANTIGRAVITY_BRIDGE_UNAVAILABLE", request_sent=False)
        if os.name == "nt" and Path(node).suffix.lower() != ".exe":
            raise BridgeError("ANTIGRAVITY_NODE_NOT_EXECUTABLE", request_sent=False, permanent=True)
        return node

    def preflight(self) -> None:
        self._resolve_node()

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            for process, job in self._processes.items():
                _stop_process_tree(process, job)

    def call(self, op: str, **fields: Any) -> dict[str, Any]:
        node = self._resolve_node()
        try:
            payload = json.dumps(
                {**fields, "op": op, "timeout_ms": self.timeout_ms}, ensure_ascii=False,
                allow_nan=False,
            ).encode("utf-8")
        except (TypeError, ValueError, OverflowError) as error:
            raise BridgeError("ANTIGRAVITY_BRIDGE_INPUT_INVALID", request_sent=False, permanent=True) from error
        if len(payload) > 64 * 1024:
            raise BridgeError("ANTIGRAVITY_BRIDGE_INPUT_TOO_LARGE", request_sent=False, permanent=True)
        job = None
        process = None
        input_started = False
        completed = False
        try:
            with self._lock:
                if self._closed:
                    raise BridgeError("ANTIGRAVITY_BRIDGE_CLOSED", request_sent=False)
                try:
                    job = _WindowsJob() if os.name == "nt" else None
                except OSError as error:
                    raise BridgeError("ANTIGRAVITY_BRIDGE_JOB_FAILED", request_sent=False) from error
                process = subprocess.Popen(
                    [node, "--no-warnings", "--max-old-space-size=128", str(self.entry)],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    env=_child_environment(),
                    creationflags=subprocess.CREATE_NO_WINDOW if job is not None else 0,
                    start_new_session=job is None,
                )
                if job is not None:
                    job.attach(process.pid)
                self._processes[process] = job
            with self._lock:
                if self._closed:
                    raise BridgeError("ANTIGRAVITY_BRIDGE_CLOSED", request_sent=False)
                input_started = True
            stdout, _ = process.communicate(payload, timeout=self.timeout_ms / 1000 + 4)
            completed = True
        except (OSError, subprocess.TimeoutExpired) as error:
            code = (
                "ANTIGRAVITY_BRIDGE_TIMEOUT" if isinstance(error, subprocess.TimeoutExpired)
                else "ANTIGRAVITY_BRIDGE_PROCESS_FAILED"
            )
            raise BridgeError(code, request_sent=input_started) from error
        finally:
            try:
                with self._lock:
                    if process is not None:
                        self._processes.pop(process, None)
                    if not completed:
                        _stop_process_tree(process, job)
                    elif job is not None:
                        with suppress(OSError):
                            job.close()
                if process is not None and not completed:
                    with suppress(OSError, subprocess.TimeoutExpired):
                        process.wait(timeout=2)
            finally:
                if process is not None:
                    _close_process_pipes(process)
        if not stdout or len(stdout) > 32 * 1024:
            raise BridgeError("ANTIGRAVITY_BRIDGE_RESPONSE_INVALID", request_sent=True)
        try:
            result = json.loads(stdout)
        except (UnicodeError, ValueError) as error:
            raise BridgeError("ANTIGRAVITY_BRIDGE_RESPONSE_INVALID", request_sent=True) from error
        if isinstance(result, dict) and type(result.get("protocol_version")) is int and result["protocol_version"] == 1:
            if process.returncode == 0 and result.get("ok") is True:
                if result.get("op") == op and result.get("host") == "antigravity":
                    return result
            if (
                process.returncode == 1 and result.get("ok") is False
                and result.get("request_sent") is False and result.get("retryable") is False
                and result.get("error_code") in (
                    "INVALID_INPUT", "INVALID_JSON", "INPUT_TOO_LARGE", "PROMPT_TOO_LARGE", "UNSUPPORTED_OP"
                )
            ):
                raise BridgeError("ANTIGRAVITY_BRIDGE_REQUEST_REJECTED", request_sent=False, permanent=True)
        raise BridgeError("ANTIGRAVITY_BRIDGE_RESPONSE_INVALID", request_sent=True)
