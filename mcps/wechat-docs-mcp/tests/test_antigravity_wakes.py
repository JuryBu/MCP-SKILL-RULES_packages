from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx
import pytest

from wechat_docs_mcp.antigravity_bridge_client import BridgeError
from wechat_docs_mcp.antigravity_wakes import AntigravityWakeNotifier, AntigravityWakeWorker
from wechat_docs_mcp.document_monitor import DocumentMonitorStore
from wechat_docs_mcp.ledger import EventLedger, LedgerError
from wechat_docs_mcp.schema import HOST_SUBSCRIPTION_TABLES
from wechat_docs_mcp.wake_notifier import CodexWakeNotifier


class FakeBridge:
    def __init__(self, responses: list[Any]) -> None:
        self.responses = iter(responses)
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def call(self, op: str, **fields: Any) -> dict[str, Any]:
        self.calls.append((op, fields))
        if op == "health":
            return {"ready": True}
        response = next(self.responses)
        if isinstance(response, Exception):
            raise response
        return response


def _wechat(tmp_path: Path) -> tuple[EventLedger, dict[str, Any], dict[str, Any], str]:
    ledger = EventLedger(tmp_path / "test.sqlite3")
    ledger.register_route("route-a", identity={}, state="active")
    codex = ledger.register_subscription("route-a", "codex-conversation", 1)
    agy = ledger.register_subscription(
        "route-a", "agy-conversation", 1, target_host="antigravity", delivery_policy="when_idle",
    )
    event = ledger.ingest_event("route-a", "inbound-1", "text", {"visible_text": "test message body"})
    return ledger, codex, agy, event["event_id"]


def _documents(
    ledger: EventLedger,
) -> tuple[DocumentMonitorStore, dict[str, Any], dict[str, Any]]:
    store = DocumentMonitorStore(ledger)
    store.register_monitor(
        "doc", "synthetic-document", "manage.query_file_info", {"file_id": "synthetic-document"},
        "initial", {"payload_type": "dict"}, monitor_id="monitor-a", policy_ref="test-policy",
    )
    codex = store.register_subscription("monitor-a", "codex-conversation", 1)
    agy = store.register_subscription("monitor-a", "agy-conversation", 1, target_host="antigravity")
    return store, codex, agy


def test_host_filtered_wakes_exact_ack_and_compact_list(tmp_path: Path) -> None:
    ledger, codex, agy, event_id = _wechat(tmp_path)
    expected_pending = ledger.list_pending(agy["subscription_id"])[0]
    compact = ledger.list_pending(agy["subscription_id"], compact=True)[0]
    assert compact == {key: value for key, value in expected_pending.items() if key != "payload_json"}
    with pytest.raises(LedgerError) as strict:
        ledger.list_pending("route-a", require_subscription=True)
    assert strict.value.code == "SUBSCRIPTION_NOT_FOUND"
    with pytest.raises(LedgerError) as legacy:
        ledger.list_pending("route-a")
    assert legacy.value.code == "AMBIGUOUS_SUBSCRIPTION"
    codex_wake, = ledger.list_wakes_for_notification()
    agy_wake, = ledger.list_wakes_for_notification(target_host="antigravity")
    assert codex_wake["subscription_id"] == codex["subscription_id"]
    assert agy_wake["subscription_id"] == agy["subscription_id"]
    assert agy_wake["delivery_policy"] == "when_idle"
    with pytest.raises(LedgerError):
        ledger.ack(codex["subscription_id"], 1, agy_wake["wake_id"], [event_id])
    assert ledger.ack(agy["subscription_id"], 1, agy_wake["wake_id"], [event_id])["pending_count"] == 0
    assert [event["event_id"] for event in ledger.list_pending(codex["subscription_id"])] == [event_id]


def test_unknown_is_saved_before_delivery_and_queries_same_id_after_reopen(tmp_path: Path) -> None:
    ledger, _, agy, _ = _wechat(tmp_path)
    original = ledger.list_wakes_for_notification(target_host="antigravity")[0]["notification_id"]

    class ObservedFailure:
        def call(self, op: str, **fields: Any) -> dict[str, Any]:
            assert op == "deliver"
            assert fields["notification_id"] == original
            assert fields["delivery_policy"] == "when_idle"
            assert fields["message_visibility"] == "visible"
            assert "test message body" not in fields["prompt"]
            assert ledger.list_notification_attempts(agy["subscription_id"])[0]["state"] == "unknown"
            raise BridgeError("ANTIGRAVITY_BRIDGE_TIMEOUT", request_sent=True)

    assert AntigravityWakeNotifier(ledger, ObservedFailure()).submit_pending()["unknown_count"] == 1
    restarted_ledger = EventLedger(ledger.path)
    waiting = FakeBridge([{"outcome": "unknown"}])
    assert AntigravityWakeNotifier(restarted_ledger, waiting).submit_pending()["unknown_count"] == 1
    assert waiting.calls == [("query", {"conversation_id": "agy-conversation", "notification_id": original})]
    reconciled = FakeBridge([{"outcome": "accepted", "evidence": "trajectory_query"}])
    assert AntigravityWakeNotifier(restarted_ledger, reconciled).submit_pending()["submitted_count"] == 1
    assert reconciled.calls == waiting.calls
    assert restarted_ledger.get_active_wake(agy["subscription_id"])["state"] == "submitted"


def test_retryable_before_send_reuses_identity_and_permanent_stops(tmp_path: Path) -> None:
    ledger, _, agy, _ = _wechat(tmp_path)
    blocked = FakeBridge([
        {"outcome": "busy", "request_sent": False, "retryable": True},
        {"outcome": "rejected_permanent", "request_sent": False, "retryable": False},
    ])
    assert AntigravityWakeNotifier(ledger, blocked).submit_pending()["deferred_count"] == 1
    assert ledger.list_notification_attempts(agy["subscription_id"])[0]["state"] == "prepared"
    assert AntigravityWakeNotifier(ledger, blocked).submit_pending()["rejected_count"] == 1
    assert [call[0] for call in blocked.calls] == ["deliver", "deliver"]
    assert len({fields["notification_id"] for _, fields in blocked.calls}) == 1
    assert AntigravityWakeNotifier(ledger, blocked).submit_pending()["candidate_count"] == 0
    assert ledger.get_active_wake(agy["subscription_id"]) is not None


def test_document_permanent_notice_keeps_ackable_wake(tmp_path: Path) -> None:
    ledger, _, _, _ = _wechat(tmp_path)
    store, codex, agy = _documents(ledger)
    now = datetime.now(timezone.utc)
    store.record_poll_success("monitor-a", "next", {"payload_type": "dict"}, observed_at=now)
    store.promote_ready(now=now + timedelta(minutes=6))
    assert [wake["subscription_id"] for wake in store.list_wakes_for_notification()] == [
        codex["subscription_id"]
    ]
    bridge = FakeBridge([{"outcome": "rejected_permanent", "request_sent": False, "retryable": False}])
    notifier = AntigravityWakeNotifier(ledger, bridge, monitor_store=store)
    assert notifier.submit_pending()["rejected_count"] == 1
    assert bridge.calls[0][1]["prompt"].startswith("[TDOCS_MONITOR_WAKE]")
    assert notifier.submit_pending()["candidate_count"] == 0
    wake = store.get_active_wake(agy["subscription_id"])
    batch_id = store.list_pending(agy["subscription_id"])[0]["batch_id"]
    with pytest.raises(LedgerError):
        store.ack(codex["subscription_id"], 1, wake["wake_id"], [batch_id])
    assert store.ack(agy["subscription_id"], 1, wake["wake_id"], [batch_id])["pending_count"] == 0
    assert len(store.list_pending(codex["subscription_id"])) == 1


def test_antigravity_slow_work_does_not_hold_codex_delivery(tmp_path: Path) -> None:
    ledger, _, _, _ = _wechat(tmp_path)
    entered = threading.Event()
    complete = threading.Event()

    class SlowBridge:
        def call(self, op: str, **fields: Any) -> dict[str, Any]:
            if op == "deliver":
                entered.set()
                assert complete.wait(timeout=5)
                return {"outcome": "accepted", "request_sent": True}
            assert op == "health"
            return {"ready": True}

    bridge = SlowBridge()
    worker = AntigravityWakeWorker({"wechat": AntigravityWakeNotifier(ledger, bridge)}, bridge)
    runtime = tmp_path / "runtime.json"
    runtime.write_text(json.dumps({"controlUrl": "http://127.0.0.1:12345"}), encoding="utf-8")
    token = tmp_path / "test-token"
    token.write_text("synthetic-token", encoding="utf-8")
    seen: list[dict[str, Any]] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        return httpx.Response(200, json={"ok": True, "outcome": "accepted"})

    try:
        worker.schedule("wechat")
        assert entered.wait(timeout=3)
        with httpx.Client(transport=httpx.MockTransport(handle)) as client:
            assert CodexWakeNotifier(
                ledger, runtime, token, "test", "test", client=client, message_visibility="hidden",
            ).submit_pending()["submitted_count"] == 1
        assert seen[0]["threadId"] == "codex-conversation"
        assert seen[0]["messageVisibility"] == "hidden"
        assert worker.status("wechat")["worker_active"] is True
    finally:
        complete.set()
        worker.close()


def test_v6_to_v7_preserves_active_wake_and_no_replay_for_both_tables(tmp_path: Path) -> None:
    ledger, codex, _, event_id = _wechat(tmp_path)
    store, docs_codex, _ = _documents(ledger)
    now = datetime.now(timezone.utc)
    store.record_poll_success("monitor-a", "new-baseline", {"payload_type": "dict"}, observed_at=now)
    store.promote_ready(now=now + timedelta(minutes=6))
    document_wake = store.get_active_wake(docs_codex["subscription_id"])
    event_wake = ledger.get_active_wake(codex["subscription_id"])
    with sqlite3.connect(ledger.path) as connection:
        for table in HOST_SUBSCRIPTION_TABLES:
            connection.execute(f"ALTER TABLE {table} DROP COLUMN target_host")
            connection.execute(f"ALTER TABLE {table} DROP COLUMN delivery_policy")
        connection.execute("DROP TABLE tdocs_notification_blocks")
        connection.execute("UPDATE schema_meta SET value='6' WHERE key='schema_version'")
    migrated = EventLedger(ledger.path)
    assert DocumentMonitorStore(migrated).get_active_wake(docs_codex["subscription_id"]) == document_wake
    assert DocumentMonitorStore(migrated).get_subscription(docs_codex["subscription_id"])["target_host"] == "codex"
    assert migrated.get_active_wake(codex["subscription_id"]) == event_wake
    assert migrated.get_subscription(codex["subscription_id"])["target_host"] == "codex"
    assert migrated.get_subscription(codex["subscription_id"])["delivery_policy"] == "next_model_boundary"
    assert [event["event_id"] for event in migrated.list_pending(codex["subscription_id"])] == [event_id]
    assert migrated.migration["schema_version"] == 7
    assert ".v6-backup." in str(migrated.migration["backup_path"])
    assert EventLedger(ledger.path).migration["migrated"] is False
