from __future__ import annotations

import io
import os
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from wechat_docs_mcp import antigravity_bridge_client
from wechat_docs_mcp.antigravity_bridge_client import AntigravityBridgeClient, BridgeError


def test_unavailable_bridge_does_not_report_a_send(tmp_path: Path) -> None:
    client = AntigravityBridgeClient(entry=tmp_path / "missing.mjs")
    with pytest.raises(BridgeError) as error:
        client.call("deliver", notification_id="test")
    assert not error.value.request_sent


def test_preflight_uses_toolkit_node_after_wechat_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    entry = tmp_path / "fixture.mjs"
    entry.touch()
    monkeypatch.setenv("CODEX_TOOLKIT_NODE_EXE", "toolkit-node.exe")
    monkeypatch.delenv("WECHAT_DOCS_MCP_NODE_EXE", raising=False)
    monkeypatch.setattr(shutil, "which", lambda name: name if name.endswith(".exe") else None)
    monkeypatch.setattr(subprocess, "Popen", lambda *args, **kwargs: pytest.fail("preflight must not spawn"))
    client = AntigravityBridgeClient(entry=entry)
    assert client.node_exe == "toolkit-node.exe"
    client.preflight()
    monkeypatch.setenv("WECHAT_DOCS_MCP_NODE_EXE", "wechat-node.exe")
    assert AntigravityBridgeClient(entry=entry).node_exe == "wechat-node.exe"
    assert AntigravityBridgeClient(entry=entry, node_exe="direct.exe").node_exe == "direct.exe"


@pytest.mark.skipif(os.name != "nt", reason="tests Windows job attachment and cleanup")
@pytest.mark.parametrize("attach_fails", [True, False])
def test_cleanup_failures_preserve_original_send_boundary_and_close_resources(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, attach_fails: bool
) -> None:
    entry = tmp_path / "fixture.mjs"
    entry.touch()
    steps: list[str] = []

    class FakeJob:
        def attach(self, pid: int) -> None:
            if attach_fails:
                raise OSError("job attachment failed")

        def close(self) -> None:
            steps.append("job_closed")

    class FakeProcess:
        pid = 10

        def __init__(self) -> None:
            self.stdin = io.BytesIO()
            self.stdout = io.BytesIO()
            self.stderr = io.BytesIO()

        def communicate(self, payload: bytes, timeout: float) -> None:
            steps.append("input_started")
            raise subprocess.TimeoutExpired("synthetic-node", timeout)

        def kill(self) -> None:
            steps.append("kill")
            raise OSError("synthetic termination error")

        def wait(self, timeout: float) -> None:
            steps.append("wait")
            raise subprocess.TimeoutExpired("synthetic-node", timeout)

    process = FakeProcess()
    monkeypatch.setattr(shutil, "which", lambda name: "synthetic-node.exe")
    monkeypatch.setattr(antigravity_bridge_client, "_WindowsJob", FakeJob)
    monkeypatch.setattr(subprocess, "Popen", lambda *args, **kwargs: process)
    with pytest.raises(BridgeError) as error:
        AntigravityBridgeClient(entry=entry).call("deliver")
    assert error.value.request_sent is not attach_fails
    assert error.value.code == (
        "ANTIGRAVITY_BRIDGE_PROCESS_FAILED" if attach_fails else "ANTIGRAVITY_BRIDGE_TIMEOUT"
    )
    assert steps == ([] if attach_fails else ["input_started"]) + ["job_closed", "kill", "wait"]
    assert process.stdin.closed and process.stdout.closed and process.stderr.closed


@pytest.mark.skipif(shutil.which("node") is None, reason="Node runtime not installed")
@pytest.mark.parametrize("error_code, request_sent", [("INVALID_INPUT", False), ("BRIDGE_INTERNAL_ERROR", True)])
def test_only_proven_input_rejection_is_known_not_sent(
    tmp_path: Path, error_code: str, request_sent: bool
) -> None:
    entry = tmp_path / "rejection-fixture.mjs"
    entry.write_text(
        '''
let input = "";
for await (const chunk of process.stdin) input += chunk;
const req = JSON.parse(input);
console.log(JSON.stringify({
  ok: false, protocol_version: 1, error_code: req.error_code, request_sent: false, retryable: false
}));
process.exitCode = 1;
''',
        encoding="utf-8",
    )
    with pytest.raises(BridgeError) as error:
        AntigravityBridgeClient(entry=entry, node_exe=shutil.which("node")).call(
            "deliver", error_code=error_code
        )
    assert error.value.request_sent is request_sent
    assert error.value.permanent is not request_sent


@pytest.mark.skipif(shutil.which("node") is None, reason="Node runtime not installed")
def test_close_cancels_all_inflight_calls_without_reclassifying_them(tmp_path: Path) -> None:
    entry = tmp_path / "suspended-fixture.mjs"
    entry.write_text(
        '''
import { writeFileSync } from "node:fs";
let input = "";
for await (const chunk of process.stdin) input += chunk;
writeFileSync(JSON.parse(input).ready_path, "input received");
setInterval(() => {}, 1000);
''',
        encoding="utf-8",
    )
    client = AntigravityBridgeClient(entry=entry, node_exe=shutil.which("node"), timeout_ms=10000)
    ready_paths = [tmp_path / "first-ready", tmp_path / "second-ready"]
    with ThreadPoolExecutor(max_workers=2) as executor:
        calls = [
            executor.submit(client.call, "deliver", ready_path=str(path))
            for path in ready_paths
        ]
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and not all(path.is_file() for path in ready_paths):
                time.sleep(0.01)
            assert all(path.is_file() for path in ready_paths)
        finally:
            client.close()
        for call in calls:
            with pytest.raises(BridgeError) as in_flight:
                call.result(timeout=3)
            assert in_flight.value.request_sent
    assert not client._processes
    with pytest.raises(BridgeError) as stopped:
        client.call("deliver", ready_path=str(tmp_path / "not-started"))
    assert stopped.value.code == "ANTIGRAVITY_BRIDGE_CLOSED"
    assert not stopped.value.request_sent


@pytest.mark.skipif(shutil.which("node") is None, reason="Node runtime not installed")
def test_bridge_child_uses_clean_environment_and_reads_protocol(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PSModulePath", "invalid-path")
    monkeypatch.setenv("WECHAT_DOCS_MCP_TEST_PRIVATE", "synthetic-private-value")
    entry = tmp_path / "health-fixture.mjs"
    entry.write_text(
        '''
let input = "";
for await (const chunk of process.stdin) input += chunk;
const req = JSON.parse(input);
console.log(JSON.stringify({
  ok: true, protocol_version: 1, host: "antigravity", op: req.op,
  ready: !process.env.PSModulePath && !process.env.WECHAT_DOCS_MCP_TEST_PRIVATE
}));
''',
        encoding="utf-8",
    )
    assert AntigravityBridgeClient(entry=entry, timeout_ms=500).call("health")["ready"] is True


@pytest.mark.skipif(os.name != "nt" or shutil.which("node") is None, reason="Windows Node job test")
def test_windows_timeout_ends_descendants_owned_by_bridge(tmp_path: Path) -> None:
    entry = tmp_path / "timeout-fixture.mjs"
    helper = tmp_path / "delay_fixture.py"
    helper.write_text(
        '''
import sys
import time
from pathlib import Path
Path(sys.argv[1]).write_text("started", encoding="utf-8")
time.sleep(5.3)
Path(sys.argv[2]).write_text("late", encoding="utf-8")
''',
        encoding="utf-8",
    )
    entry.write_text(
        '''
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
let input = "";
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
const started = fileURLToPath(new URL("./spawned", import.meta.url));
const late = fileURLToPath(new URL("./late-write", import.meta.url));
spawn(request.python_exe, ["-B", request.helper, started, late], { windowsHide: true, stdio: "inherit" });
setInterval(() => {}, 1000);
''',
        encoding="utf-8",
    )
    with pytest.raises(BridgeError) as error:
        AntigravityBridgeClient(entry=entry, timeout_ms=500).call(
            "deliver", python_exe=sys.executable, helper=str(helper),
        )
    assert error.value.code == "ANTIGRAVITY_BRIDGE_TIMEOUT"
    assert error.value.request_sent is True
    started = tmp_path / "spawned"
    assert started.is_file()
    time.sleep(max(0.2, 5.5 - (time.time() - started.stat().st_mtime)))
    assert not (tmp_path / "late-write").exists()
