from __future__ import annotations

import shutil
import subprocess
import threading
import time
from pathlib import Path
from types import ModuleType

import pytest

from wechat_docs_mcp import ledger as ledger_module
from wechat_docs_mcp.antigravity_bridge_client import AntigravityBridgeClient
from wechat_docs_mcp.antigravity_wakes import AntigravityWakeNotifier, AntigravityWakeWorker
from wechat_docs_mcp.document_monitor import DocumentMonitorStore
from wechat_docs_mcp.ledger import EventLedger, LedgerError


@pytest.fixture
def server_and_ledger(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[ModuleType, EventLedger]:
    monkeypatch.setenv("WECHAT_DOCS_MCP_DATA_ROOT", str(tmp_path))
    from wechat_docs_mcp import server

    monkeypatch.setattr(server, "DATA_ROOT", tmp_path)
    monkeypatch.setattr(server, "WAKE_ENABLED", True)
    monkeypatch.setattr(server, "_antigravity_wake_worker", None)
    monkeypatch.setattr(server, "_antigravity_wake_bridge", None)
    monkeypatch.setattr(server, "_antigravity_wake_closing", False)
    monkeypatch.setattr(server, "_antigravity_schedule_errors", {})
    return server, server.ledger()


def test_inactive_channels_do_not_schedule_or_report_cached_ls_health(
    server_and_ledger: tuple[ModuleType, EventLedger],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server, ledger = server_and_ledger
    ledger.register_route("synthetic-route", identity={}, state="active")
    ledger.register_subscription("synthetic-route", "codex-test", 1)
    store = DocumentMonitorStore(ledger)
    store.register_monitor(
        "doc", "synthetic-doc", "manage.query_file_info", {"file_id": "synthetic-doc"},
        "initial", {"payload_type": "dict"}, monitor_id="test-monitor", policy_ref="synthetic-policy",
    )
    docs_subscription = store.register_subscription(
        "test-monitor", "agy-docs", 1, target_host="antigravity"
    )
    store.set_subscription_state(docs_subscription["subscription_id"], 1, "paused")
    entry = tmp_path / "fixture.mjs"
    entry.touch()
    bridge = AntigravityBridgeClient(entry=entry, node_exe="synthetic-node.exe")
    monkeypatch.setattr(shutil, "which", lambda name: name)
    monkeypatch.setattr(subprocess, "Popen", lambda *args, **kwargs: pytest.fail("status must not spawn"))
    monkeypatch.setattr(server, "AntigravityBridgeClient", lambda: bridge)
    for channel in ("wechat", "tdocs"):
        assert not server._schedule_antigravity_wakes(channel)
        assert server._antigravity_wake_worker is None
        status = server._antigravity_wake_status(channel, ledger)
        assert status["local_preflight_ready"] is True
        assert status["ready"] is None and status["last_checked_at"] is None

    class StaleWorker:
        def __init__(self) -> None:
            self.cleared: list[str] = []

        def status(self, channel: str) -> dict:
            return {"ready": True, "last_checked_at": "old", "last_attempt_at": "old", "worker_active": True}

        def schedule(self, channel: str) -> None:
            pytest.fail("inactive channel must not schedule")

        def clear_channel(self, channel: str) -> None:
            self.cleared.append(channel)

    worker = StaleWorker()
    monkeypatch.setattr(server, "_antigravity_wake_worker", worker)
    server._antigravity_schedule_errors["tdocs"] = "PreviousError"
    server._try_schedule_antigravity_wakes("tdocs")
    assert server._antigravity_wake_worker is worker
    assert worker.cleared == ["tdocs"]
    monkeypatch.setattr(shutil, "which", lambda name: None)
    for channel in ("wechat", "tdocs"):
        status = server._antigravity_wake_status(channel, ledger)
        assert status["ready"] is None and status["last_checked_at"] is None
        assert status["worker_active"] and status["schedule_error"] is None
        assert status["local_preflight_ready"] is False
        assert status["local_preflight_error_code"] == "ANTIGRAVITY_BRIDGE_UNAVAILABLE"


def test_shutdown_closes_bridge_before_waiting_and_prevents_reschedule(
    server_and_ledger: tuple[ModuleType, EventLedger],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server, ledger = server_and_ledger
    ledger.register_route("synthetic-route", identity={}, state="active")
    ledger.register_subscription("synthetic-route", "test-client", 1, target_host="antigravity")
    order: list[str] = []

    class FakeBridge:
        def close(self) -> None:
            order.append("cancel")

    class FakeWorker:
        def schedule(self, channel: str) -> None:
            order.append(channel)

        def close(self) -> None:
            FakeBridge().close()
            order.append("wait")

    monkeypatch.setattr(server, "_antigravity_wake_bridge", FakeBridge())
    monkeypatch.setattr(server, "_antigravity_wake_worker", FakeWorker())
    monkeypatch.setenv("WECHAT_DOCS_MCP_AUTO_POLL", "1")
    monkeypatch.setenv("WECHAT_DOCS_MCP_TDOCS_AUTO_POLL", "1")
    monkeypatch.setattr(server, "wechat_poll_start", lambda interval: {"status": "ok"})
    monkeypatch.setattr(server, "tdocs_monitor_poll_start", lambda interval: {"status": "ok"})
    monkeypatch.setattr(server, "wechat_poll_stop", lambda: order.append("wechat_stop"))
    monkeypatch.setattr(server, "tdocs_monitor_poll_stop", lambda: order.append("tdocs_stop"))
    monkeypatch.setattr(server.mcp, "run", lambda **kwargs: order.append("stdio_end"))
    assert server._schedule_antigravity_wakes("wechat")
    server.main()
    assert not server._schedule_antigravity_wakes("wechat")
    assert order == ["wechat", "stdio_end", "cancel", "wait", "tdocs_stop", "wechat_stop"]


def test_worker_error_does_not_lose_later_requested_channel(monkeypatch: pytest.MonkeyPatch) -> None:
    from wechat_docs_mcp import antigravity_wakes

    failing = threading.Event()
    resume = threading.Event()
    second = threading.Event()
    count = 0

    def clock() -> str:
        nonlocal count
        count += 1
        if count == 1:
            failing.set()
            assert resume.wait(timeout=3)
            raise RuntimeError("synthetic clock failure")
        return "synthetic-time"

    class Notifier:
        def has_active_subscriptions(self) -> bool:
            return True

        def submit_pending(self) -> dict:
            second.set()
            return {"candidate_count": 0}

    class Bridge:
        def call(self, operation: str) -> dict:
            assert operation == "health"
            return {"ready": True}

        def close(self) -> None:
            resume.set()

    monkeypatch.setattr(antigravity_wakes, "utc_now", clock)
    worker = AntigravityWakeWorker({"wechat": Notifier(), "tdocs": Notifier()}, Bridge())
    try:
        worker.schedule("wechat")
        assert failing.wait(timeout=3)
        worker.schedule("tdocs")
        resume.set()
        assert second.wait(timeout=3)
        with worker._lock:
            thread = worker._thread
        if thread is not None:
            thread.join(timeout=3)
        assert worker.status("wechat")["last_error"] == "RuntimeError"
        assert worker.status("tdocs")["candidate_count"] == 0
        assert not worker.status("tdocs")["worker_active"]
        worker.clear_channel("wechat")
        assert "last_error" not in worker.status("wechat")
    finally:
        worker.close()


@pytest.mark.parametrize(
    ("runtime_flags", "cached_flags", "expected"),
    [
        (None, ("1", "0"), ["wechat"]),
        (("0", "0"), ("1", "1"), []),
        (("1", "1"), ("0", "0"), ["wechat", "tdocs"]),
    ],
)
def test_startup_uses_durable_release_poll_flags_with_cached_broker_environment(
    server_and_ledger: tuple[ModuleType, EventLedger],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    runtime_flags: tuple[str, str] | None,
    cached_flags: tuple[str, str],
    expected: list[str],
) -> None:
    from json import dumps

    server, _ = server_and_ledger
    keys = ("WECHAT_DOCS_MCP_AUTO_POLL", "WECHAT_DOCS_MCP_TDOCS_AUTO_POLL")
    for key, value in zip(keys, cached_flags, strict=True):
        monkeypatch.setenv(key, value)
    if runtime_flags is not None:
        runtime = tmp_path / "config" / "service-runtime.json"
        runtime.parent.mkdir()
        runtime.write_text(dumps({"environment": dict(zip(keys, runtime_flags, strict=True))}), encoding="utf-8")
    started: list[str] = []

    def start(channel: str) -> dict:
        started.append(channel)
        return {"status": "started"}

    monkeypatch.setattr(server, "wechat_poll_start", lambda interval: start("wechat"))
    monkeypatch.setattr(server, "tdocs_monitor_poll_start", lambda interval: start("tdocs"))
    monkeypatch.setattr(server, "wechat_poll_stop", lambda: None)
    monkeypatch.setattr(server, "tdocs_monitor_poll_stop", lambda: None)
    monkeypatch.setattr(server.mcp, "run", lambda **kwargs: None)
    server.main()
    assert started == expected


@pytest.mark.skipif(shutil.which("node") is None, reason="Node runtime not installed")
def test_inflight_shutdown_keeps_original_id_for_reconciliation(
    server_and_ledger: tuple[ModuleType, EventLedger],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server, ledger = server_and_ledger
    ledger.register_route("synthetic-route", identity={}, state="active")
    subscription = ledger.register_subscription(
        "synthetic-route", "test-client", 1, target_host="antigravity"
    )
    event = ledger.ingest_event("synthetic-route", "test-event", "text", {})
    wake_id = ledger.get_active_wake(subscription["subscription_id"])["wake_id"]
    observed_id = tmp_path / "observed-id"
    entry = tmp_path / "notification-fixture.mjs"
    entry.write_text(
        '''
import { appendFileSync, readFileSync } from "node:fs";
const observed = new URL("./observed-id", import.meta.url);
let input = "";
for await (const chunk of process.stdin) input += chunk;
const req = JSON.parse(input);
if (req.op === "deliver") {
  appendFileSync(observed, req.notification_id);
  setInterval(() => {}, 1000);
} else if (req.op === "query" && readFileSync(observed, "utf8") === req.notification_id) {
  console.log(JSON.stringify({
    ok: true, protocol_version: 1, op: "query", host: "antigravity",
    outcome: "accepted", evidence: "trajectory_query"
  }));
}
''',
        encoding="utf-8",
    )
    bridge = AntigravityBridgeClient(entry=entry, node_exe=shutil.which("node"), timeout_ms=10000)
    monkeypatch.setattr(server, "AntigravityBridgeClient", lambda: bridge)
    try:
        assert server._schedule_antigravity_wakes("wechat")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not observed_id.is_file():
            time.sleep(0.01)
        assert observed_id.read_text(encoding="utf-8") == wake_id
        assert ledger.get_active_wake(subscription["subscription_id"])["state"] == "unknown"
    finally:
        server._close_antigravity_wakes()
    assert not server._antigravity_wake_worker.status("wechat")["worker_active"]
    reopened = EventLedger(ledger.path)
    attempt, = reopened.list_notification_attempts(subscription["subscription_id"])
    assert attempt["notification_id"] == wake_id and attempt["state"] == "unknown"
    new_bridge = AntigravityBridgeClient(entry=entry, node_exe=shutil.which("node"), timeout_ms=1000)
    assert AntigravityWakeNotifier(reopened, new_bridge).submit_pending()["submitted_count"] == 1
    assert observed_id.read_text(encoding="utf-8") == wake_id
    assert reopened.ack(
        subscription["subscription_id"], 1, wake_id, [event["event_id"]]
    )["pending_count"] == 0


def test_owner_reference_and_expiry_compare_nanoseconds_and_offsets(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ledger = EventLedger(tmp_path / "auth.sqlite3")
    ledger.register_route("synthetic-route", identity={}, state="active")
    payload = {"text": "synthetic"}
    expires_at = "2026-01-01T00:00:00.123456791Z"
    draft = ledger.prepare_draft("synthetic-route", "tdocs_test", payload, expires_at)
    draft_id = draft["draft_id"]
    reference = {
        "conversation_id": "codex-test", "turn_id": "synthetic-turn", "message_item_id": "synthetic-item",
        "role": "user", "authorized_at": "2026-01-01T08:00:00.123456789+08:00",
    }
    with pytest.raises(LedgerError) as too_early:
        ledger.approve_draft(
            draft_id, payload, [reference], "key", called_at="2026-01-01T00:00:00.123456789Z"
        )
    assert too_early.value.code == "OWNER_AUTH_FUTURE"
    with pytest.raises(LedgerError) as expired:
        ledger.approve_draft(draft_id, payload, [reference], "key", called_at=expires_at)
    assert expired.value.code == "DRAFT_EXPIRED"
    assert ledger.approve_draft(
        draft_id, payload, [reference], "key", called_at="2026-01-01T00:00:00.123456790Z"
    )["state"] == "APPROVED"
    assert ledger.get_draft(draft_id)["owner_authorization_refs"] == [reference]
    with pytest.raises(LedgerError) as preflight_expired:
        ledger.require_approved_draft(draft_id, payload, "key", called_at=expires_at)
    assert preflight_expired.value.code == "DRAFT_EXPIRED"
    monkeypatch.setattr(ledger_module, "utc_now", lambda: "2026-01-01T00:00:00.123456790Z")
    assert ledger.require_approved_draft(draft_id, payload, "key")["state"] == "APPROVED"
    assert ledger.acquire_draft_execution(
        draft_id, payload, "key", "synthetic-execution", "2026-01-01T00:01:00Z",
        lease_scope="synthetic-tdocs",
    )["state"] == "EXECUTING"


def test_invalid_owner_timestamp_is_ledger_error_and_legacy_codex_remains_valid(tmp_path: Path) -> None:
    ledger = EventLedger(tmp_path / "auth.sqlite3")
    ledger.register_route("synthetic-route", identity={}, state="active")
    draft = ledger.prepare_draft("synthetic-route", "tdocs_test", {}, "2026-01-02T00:00:00Z")
    reference = {
        "conversation_id": "codex-test", "turn_id": "synthetic-turn", "message_item_id": "synthetic-item",
        "role": "user",
    }
    for invalid_stamp in ("unparseable", None, "2026-01-01T00:00:00", "2026-01-01T00:00:00.1234567890Z"):
        with pytest.raises(LedgerError) as error:
            ledger.approve_draft(
                draft["draft_id"], {}, [{**reference, "authorized_at": invalid_stamp}],
                "key", called_at="2026-01-01T00:00:01Z",
            )
        assert error.value.code == "OWNER_AUTH_INVALID"
    assert ledger.approve_draft(
        draft["draft_id"], {},
        [{**reference, "authorized_at": "2026-01-01 08:00:00.123456+0800"}],
        "key", called_at="2026-01-01T00:00:01Z",
    )["state"] == "APPROVED"
