from __future__ import annotations

import os
import shutil
import sys
import time
from pathlib import Path

import pytest

from wechat_docs_mcp.antigravity_bridge_client import AntigravityBridgeClient, BridgeError


def test_unavailable_bridge_does_not_report_a_send(tmp_path: Path) -> None:
    client = AntigravityBridgeClient(entry=tmp_path / "missing.mjs")
    with pytest.raises(BridgeError) as error:
        client.call("deliver", notification_id="test")
    assert not error.value.request_sent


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
