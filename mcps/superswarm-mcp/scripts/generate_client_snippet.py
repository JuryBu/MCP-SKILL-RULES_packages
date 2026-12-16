#!/usr/bin/env python3
"""
SuperSwarm MCP 五端独立可选装配置片段生成与本地 stdio 探活脚本（纯标准库、零依赖）。

设计原则：
1. 只读生成当前用户目录的脱敏配置片段，绝不自动改写用户现有客户端配置；
2. 不依赖且不重启任何共享 HTTP 网关（如 14588 broker），方便随时独立开关；
3. 可选执行 --probe，对本地 superswarm-core 可执行文件发起只读 initialize + tools/list 探活，
   校验工具数、返回体积（< 10 KiB 预算）及进程秒退零残留。
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")


def default_data_root() -> Path:
    env_root = os.environ.get("SUPERSWARM_DATA_ROOT", "").strip()
    if env_root:
        return Path(env_root)
    return Path.home() / ".codex-toolkit" / "superswarm"


def default_core_exe(data_root: Path) -> Path:
    exe_name = "superswarm-core.exe" if os.name == "nt" else "superswarm-core"
    return data_root / "bin" / exe_name


def render_json_snippet(core_exe: Path, data_root: Path) -> str:
    payload = {
        "superswarm": {
            "command": str(core_exe),
            "args": [],
            "env": {
                "SUPERSWARM_DATA_ROOT": str(data_root),
            },
        }
    }
    return json.dumps(payload, ensure_ascii=False, indent=2)


def toml_escape(path_str: str) -> str:
    return path_str.replace("\\", "\\\\").replace('"', '\\"')


def render_codex_toml_snippet(core_exe: Path, data_root: Path) -> str:
    return "\n".join(
        [
            "[mcp_servers.superswarm]",
            f'command = "{toml_escape(str(core_exe))}"',
            "args = []",
            "",
            "[mcp_servers.superswarm.env]",
            f'SUPERSWARM_DATA_ROOT = "{toml_escape(str(data_root))}"',
        ]
    )


def probe_stdio(core_exe: Path, data_root: Path, timeout_sec: float) -> tuple[bool, dict]:
    if not core_exe.is_file():
        return False, {"error": f"未找到核心程序: {core_exe}"}

    env = os.environ.copy()
    env["SUPERSWARM_DATA_ROOT"] = str(data_root)

    req_init = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "superswarm-snippet-probe", "version": "0.2.0"},
            },
        },
        ensure_ascii=False,
    )
    req_list = json.dumps(
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
        ensure_ascii=False,
    )
    stdin_payload = req_init + "\n" + req_list + "\n"

    t0 = time.perf_counter()
    try:
        proc = subprocess.run(
            [str(core_exe)],
            input=stdin_payload,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            timeout=timeout_sec,
        )
    except subprocess.TimeoutExpired:
        return False, {"error": f"stdio 探活超时（>{timeout_sec:.1f}s）"}
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    tools_resp = None
    tools_raw_bytes = 0
    for line in proc.stdout.splitlines():
        line_s = line.strip()
        if not line_s:
            continue
        try:
            obj = json.loads(line_s)
        except json.JSONDecodeError:
            continue
        if obj.get("id") == 2 and "result" in obj:
            tools_resp = obj["result"]
            tools_raw_bytes = len(line_s.encode("utf-8"))
            break

    if proc.returncode != 0 or tools_resp is None:
        return False, {
            "returncode": proc.returncode,
            "elapsed_ms": elapsed_ms,
            "stderr_preview": (proc.stderr or "")[:400],
            "error": "未收到有效的 tools/list 响应",
        }

    tools = tools_resp.get("tools") or []
    tool_names = [t.get("name") for t in tools if isinstance(t, dict)]
    expected_min = {"pool_status", "swarm_spawn", "swarm_send", "swarm_collect", "swarm_release", "pool_manage"}
    missing = sorted(expected_min - set(tool_names))
    ok = (not missing) and (tools_raw_bytes < 10240)
    return ok, {
        "ok": ok,
        "returncode": proc.returncode,
        "elapsed_ms": elapsed_ms,
        "tool_count": len(tool_names),
        "tools": tool_names,
        "missing_expected_tools": missing,
        "tools_list_bytes": tools_raw_bytes,
        "under_10kib_budget": tools_raw_bytes < 10240,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="生成 SuperSwarm MCP 五端独立可选装配置片段（只读输出，不改写线上配置）"
    )
    parser.add_argument(
        "--data-root",
        type=Path,
        default=None,
        help="仓外私有数据目录（默认读取 SUPERSWARM_DATA_ROOT 或 ~/.codex-toolkit/superswarm）",
    )
    parser.add_argument(
        "--core-exe",
        type=Path,
        default=None,
        help="superswarm-core 可执行文件路径（默认 <data-root>/bin/superswarm-core[.exe]）",
    )
    parser.add_argument(
        "--format",
        choices=("all", "json", "toml"),
        default="all",
        help="输出配置格式（all=同时输出 JSON 与 Codex TOML）",
    )
    parser.add_argument(
        "--probe",
        action="store_true",
        help="对本地 superswarm-core 执行一次只读 stdio initialize + tools/list 探活验证",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=10.0,
        help="stdio 探活超时秒数（默认 10s）",
    )
    args = parser.parse_args()

    data_root = (args.data_root or default_data_root()).resolve()
    core_exe = (args.core_exe or default_core_exe(data_root)).resolve()

    if args.format in ("all", "json"):
        print("=== Antigravity / Claude Code / Windsurf (mcpServers JSON 片段) ===")
        print(render_json_snippet(core_exe, data_root))
        print()

    if args.format in ("all", "toml"):
        print("=== Codex CLI / Desktop (config.toml 片段) ===")
        print(render_codex_toml_snippet(core_exe, data_root))
        print()

    if args.probe:
        ok, report = probe_stdio(core_exe, data_root, args.timeout)
        print("=== 本地独立 stdio 探活结果 ===")
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0 if ok else 2

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
