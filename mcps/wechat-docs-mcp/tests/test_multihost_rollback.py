from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zipfile import ZipFile

import pytest

from ops.release_probe import PARKING_TABLE, ledger_state, switch_host_ledger
from wechat_docs_mcp.document_monitor import DocumentMonitorStore
from wechat_docs_mcp.ledger import EventLedger
from wechat_docs_mcp.schema import SCHEMA_VERSION, ensure_schema


PACKAGE_ROOT = Path(__file__).resolve().parents[1]
OLD_REF = "8df46400c19b15af9d3b7926049f9706a2348ab9"
SOURCE_TREE = Path("mcps/wechat-docs-mcp/src")
ROUTE = "synthetic-route"
MONITOR = "synthetic-monitor"
CONVERSATION = "synthetic-shared-conversation"
START = datetime(2026, 1, 1, tzinfo=timezone.utc)
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _query(path: Path, statement: str, parameters: tuple = ()) -> list[tuple]:
    with closing(sqlite3.connect(path)) as connection:
        return connection.execute(statement, parameters).fetchall()


def _register_monitor(store: DocumentMonitorStore) -> None:
    store.register_monitor(
        "doc", "synthetic-file", "manage.query_file_info", {"file_id": "synthetic-file"},
        "baseline", {}, observed_at=START, monitor_id=MONITOR, policy_ref="synthetic-policy",
    )


def _change(store: DocumentMonitorStore, fingerprint: str, minute: int) -> str:
    result = store.record_poll_success(
        MONITOR, fingerprint, {"fixture": fingerprint}, START + timedelta(minutes=minute)
    )
    assert result["change_inserted"]
    return result["batch_id"]


def _event(ledger: EventLedger, label: str) -> str:
    return ledger.ingest_event(ROUTE, label, "text", {"text": label})["event_id"]


def _pending_ids(store: EventLedger | DocumentMonitorStore, subscription: str, key: str) -> set[str]:
    return {item[key] for item in store.list_pending(subscription)}


def _old_environment(root: Path, source: Path) -> dict[str, str]:
    environment = {name: os.environ[name] for name in ("SYSTEMROOT", "WINDIR", "PATH") if name in os.environ}
    environment.update(
        PYTHONPATH=os.pathsep.join((str(source), str(PACKAGE_ROOT))),
        PYTHONUTF8="1",
        PYTHONNOUSERSITE="1",
        HOME=str(root),
        USERPROFILE=str(root),
        TEMP=str(root),
        TMP=str(root),
        WECHAT_DOCS_MCP_DATA_ROOT=str(root),
    )
    return environment


def _legacy_source(root: Path) -> Path:
    installed_fixture = os.environ.get("WECHAT_DOCS_MCP_TEST_V6_PACKAGE_ROOT")
    if installed_fixture:
        source = Path(installed_fixture).resolve(strict=True)
        assert (source / "wechat_docs_mcp" / "schema.py").is_file()
        return source
    archive = root / "old-07.zip"
    command = subprocess.run(
        ["git", "archive", "--format=zip", f"--output={archive}", OLD_REF, SOURCE_TREE.as_posix()],
        cwd=PACKAGE_ROOT.parents[1], capture_output=True, text=True, timeout=20, creationflags=NO_WINDOW,
    )
    assert command.returncode == 0, command.stderr
    with ZipFile(archive) as bundle:
        bundle.extractall(root / "legacy-fixture")
    return root / "legacy-fixture" / SOURCE_TREE


def _run_old(source: Path, database: Path, action: str) -> dict:
    command = subprocess.run(
        [sys.executable, "-B", str(Path(__file__).resolve()), action, str(database), str(source)],
        cwd=database.parent, env=_old_environment(database.parent, source),
        capture_output=True, encoding="utf-8", timeout=30, creationflags=NO_WINDOW,
    )
    assert command.returncode == 0, command.stdout + command.stderr
    return json.loads(command.stdout)


def _old_fixture(action: str, database: Path, source: Path) -> dict:
    import wechat_docs_mcp
    from wechat_docs_mcp.server import mcp

    assert SCHEMA_VERSION == 6
    assert Path(wechat_docs_mcp.__file__).resolve().is_relative_to(source.resolve())
    assert len(mcp._tool_manager._tools) == 51
    if action == "seed-v6":
        ledger = EventLedger(database)
        ledger.register_route(ROUTE, profile="synthetic", state="active")
        ledger.register_subscription(ROUTE, CONVERSATION, 1, subscription_id="wx-codex")
        _event(ledger, "legacy-first")
        store = DocumentMonitorStore(ledger)
        _register_monitor(store)
        store.register_subscription(MONITOR, CONVERSATION, 1, subscription_id="doc-codex")
        _change(store, "legacy-document", 0)
        store.promote_ready(START + timedelta(minutes=6))
        return {"version": 6, "tool_count": 51}

    assert action == "run-v6"
    metadata = _query(database, "SELECT * FROM schema_meta ORDER BY key")
    initialization = ensure_schema(database)
    assert initialization == {"schema_version": 6, "backup_path": None, "migrated": False}
    assert _query(database, "SELECT * FROM schema_meta ORDER BY key") == metadata
    ledger = EventLedger(database)
    store = DocumentMonitorStore(ledger)

    assert ledger.get_subscription("wx-agy")["state"] == "paused"
    assert store.get_subscription("doc-agy")["state"] == "paused"
    assert {row["subscription_id"] for row in ledger.list_wakes_for_notification()} == {"wx-codex"}
    assert {row["subscription_id"] for row in store.list_wakes_for_notification()} == {"doc-codex"}

    for subscription, generation in (("wx-agy", 2), ("wx-paused", 3)):
        with pytest.raises(sqlite3.IntegrityError, match="protected in v6"):
            ledger.set_subscription_state(subscription, generation, "active")
    for subscription, generation in (("doc-agy", 2), ("doc-paused", 3)):
        with pytest.raises(sqlite3.IntegrityError, match="protected in v6"):
            store.set_subscription_state(subscription, generation, "active")
    with pytest.raises(sqlite3.IntegrityError, match="protected in v6"):
        ledger.ack("wx-agy", 2, ledger.get_active_wake("wx-agy")["wake_id"],
                   sorted(_pending_ids(ledger, "wx-agy", "event_id")))
    with pytest.raises(sqlite3.IntegrityError, match="protected in v6"):
        store.ack("doc-agy", 2, store.get_active_wake("doc-agy")["wake_id"],
                  sorted(_pending_ids(store, "doc-agy", "batch_id")))

    ledger.register_subscription(ROUTE, CONVERSATION, 5, subscription_id="wx-new-codex")
    store.register_subscription(MONITOR, CONVERSATION, 5, subscription_id="doc-new-codex")
    delta_event = _event(ledger, "during-v6")
    assert delta_event == _event(ledger, "during-v6")
    ledger.ack("wx-codex", 1, ledger.get_active_wake("wx-codex")["wake_id"], [delta_event])
    merged = _change(store, "merged-during-v6", 32)
    assert store.promote_ready(START + timedelta(minutes=38)) == [merged]
    store.ack("doc-codex", 1, store.get_active_wake("doc-codex")["wake_id"], [merged])
    still_open = _change(store, "open-during-v6", 40)
    assert still_open != merged
    assert all(row["subscription_id"].endswith("codex") for row in ledger.list_wakes_for_notification())
    assert all(row["subscription_id"].endswith("codex") for row in store.list_wakes_for_notification())
    return {"version": 6, "tool_count": 51, "event": delta_event, "merged": merged, "open": still_open}


def _agy_rows(path: Path) -> dict[str, list[tuple]]:
    owners = {
        "event_deliveries": "wx-agy",
        "subscription_wakes": "wx-agy",
        "subscription_notification_attempts": "wx-agy",
        "tdocs_batch_deliveries": "doc-agy",
        "tdocs_subscription_wakes": "doc-agy",
    }
    return {
        table: sorted(_query(path, f"SELECT * FROM {table} WHERE subscription_id=?", (subscription,)))
        for table, subscription in owners.items()
    }


def test_real_legacy_07_roundtrip_preserves_both_ledgers(tmp_path: Path) -> None:
    database = tmp_path / "fixture.sqlite3"
    old_source = _legacy_source(tmp_path)
    assert _run_old(old_source, database, "seed-v6") == {"version": 6, "tool_count": 51}
    initial = ledger_state(database, ROUTE)
    assert initial["schema_version"] == 6

    ledger = EventLedger(database)
    store = DocumentMonitorStore(ledger)
    assert SCHEMA_VERSION == 7
    assert initial["business_state_sha256"] == ledger_state(database, ROUTE)["business_state_sha256"]
    for prefix, service, key in (("wx", ledger, ROUTE), ("doc", store, MONITOR)):
        for generation, label in ((2, "agy"), (3, "paused"), (4, "closed")):
            subscription_id = f"{prefix}-{label}"
            service.register_subscription(
                key, CONVERSATION, generation, subscription_id=subscription_id,
                target_host="antigravity", delivery_policy="when_idle",
            )
            if label != "agy":
                service.set_subscription_state(subscription_id, generation, label)

    acked_event = _event(ledger, "partial-ack-v7")
    pending_event = _event(ledger, "unknown-v7")
    unknown = ledger.list_wakes_for_notification(target_host="antigravity")[0]
    ledger.mark_notification_state(unknown["notification_id"], ["prepared"], "unknown")
    ledger.ack("wx-agy", 2, unknown["wake_id"], [acked_event])
    first_batch = _change(store, "first-v7", 10)
    store.promote_ready(START + timedelta(minutes=16))
    pending_batch = _change(store, "second-v7", 20)
    store.promote_ready(START + timedelta(minutes=26))
    doc_wake = store.get_active_wake("doc-agy")["wake_id"]
    store.mark_wake_state(doc_wake, ["prepared"], "unknown")
    store.ack("doc-agy", 2, doc_wake, [first_batch])
    store.block_wake_notification(doc_wake)
    open_at_downgrade = _change(store, "open-before-downgrade", 30)
    agy_rows = _agy_rows(database)
    before_downgrade = ledger_state(database, ROUTE)
    parked = switch_host_ledger(database, 6)
    assert parked["parked"] == {"subscriptions": 1, "tdocs_monitor_subscriptions": 1}
    assert switch_host_ledger(database, 6) == parked
    assert _agy_rows(database) == agy_rows
    assert ledger_state(database, ROUTE)["business_state_sha256"] == before_downgrade["business_state_sha256"]
    assert _query(database, f"SELECT original_state FROM {PARKING_TABLE}") == [("active",), ("active",)]
    with pytest.raises(sqlite3.DatabaseError, match="start the v7 package"):
        switch_host_ledger(database, 7)

    during_old = _run_old(old_source, database, "run-v6")
    assert during_old["version"] == 6
    assert during_old["merged"] == open_at_downgrade
    assert _agy_rows(database) == agy_rows
    assert _query(database, "SELECT change_count,state FROM tdocs_monitor_batches WHERE batch_id=?",
                  (open_at_downgrade,)) == [(2, "READY")]
    latest = ledger_state(database, ROUTE)
    assert latest["events_total"] == before_downgrade["events_total"] + 1
    assert latest["business_state_sha256"] != before_downgrade["business_state_sha256"]

    ledger = EventLedger(database)
    store = DocumentMonitorStore(ledger)
    assert ledger.get_subscription("wx-agy")["state"] == "paused"
    restored = switch_host_ledger(database, 7)
    assert restored["restored"] == {"subscriptions": 1, "tdocs_monitor_subscriptions": 1}
    assert switch_host_ledger(database, 7)["restored"] == {}
    assert ledger_state(database, ROUTE)["business_state_sha256"] == latest["business_state_sha256"]
    assert _agy_rows(database) == agy_rows
    for prefix, service in (("wx", ledger), ("doc", store)):
        for label, state in (("agy", "active"), ("paused", "paused"), ("closed", "closed")):
            subscription = service.get_subscription(f"{prefix}-{label}")
            assert (subscription["state"], subscription["target_host"], subscription["delivery_policy"]) == (
                state, "antigravity", "when_idle"
            )
        subscription = service.get_subscription(f"{prefix}-new-codex")
        assert subscription["target_host"] == "codex"
        assert subscription["delivery_policy"] == "next_model_boundary"
    assert _pending_ids(ledger, "wx-agy", "event_id") == {pending_event}
    assert _pending_ids(store, "doc-agy", "batch_id") == {pending_batch}
    candidates = ledger.list_wakes_for_notification(target_host="antigravity")
    assert [(row["notification_id"], row["state"]) for row in candidates] == [(unknown["notification_id"], "unknown")]
    assert store.list_wakes_for_notification(target_host="antigravity") == []
    assert _query(database, "SELECT wake_id FROM tdocs_notification_blocks") == [(doc_wake,)]
    assert store.promote_ready(START + timedelta(minutes=46)) == [during_old["open"]]
    assert store.promote_ready(START + timedelta(minutes=47)) == []
    assert _pending_ids(store, "doc-agy", "batch_id") == {pending_batch, during_old["open"]}
    assert _query(database, "SELECT state FROM event_deliveries WHERE subscription_id='wx-codex' AND event_id=?",
                  (during_old["event"],)) == [("ACKED",)]
    assert _query(database, "SELECT state FROM tdocs_batch_deliveries WHERE subscription_id='doc-codex' AND batch_id=?",
                  (during_old["merged"],)) == [("ACKED",)]
    assert _query(database, "PRAGMA integrity_check") == [("ok",)]
    assert _query(database, "PRAGMA foreign_key_check") == []
    legacy_identity = "installed v6 fixture" if os.environ.get("WECHAT_DOCS_MCP_TEST_V6_PACKAGE_ROOT") else OLD_REF[:8]
    print(f"{legacy_identity}: schema 6→7→0.7.0/schema 6→7; 51 tools, both ACKs and pending states preserved")


def test_v6_parking_preserves_antigravity_drafts_and_attached_transfers(tmp_path: Path) -> None:
    database = tmp_path / "draft-rollback.sqlite3"
    ledger = EventLedger(database)
    ledger.register_route(ROUTE, profile="synthetic", state="active")
    ledger.register_subscription(ROUTE, CONVERSATION, 1, subscription_id="ordinary")
    ledger.register_subscription(
        ROUTE, CONVERSATION, 2, subscription_id="other-host", target_host="antigravity"
    )
    timestamp = START.isoformat()
    with closing(sqlite3.connect(database)) as connection, connection:
        draft_sql = """
            INSERT INTO outbound_drafts(
              draft_id,subscription_id,route_id,kind,payload_json,content_sha256,
              expires_at,state,created_at,updated_at
            ) VALUES(?,?,?,'attachment','{}','fixture-hash',?,'PREPARED',?,?)
        """
        transfer_sql = """
            INSERT INTO attachment_transfers(
              transfer_id,subscription_id,draft_id,route_id,direction,file_name,
              state,created_at,updated_at
            ) VALUES(?,?,?,?,'upload','fixture.bin','PREPARED',?,?)
        """
        for draft, subscription in (("codex-draft", "ordinary"), ("agy-draft", "other-host")):
            connection.execute(draft_sql, (draft, subscription, ROUTE, timestamp, timestamp, timestamp))
        for transfer, subscription, draft in (
            ("ordinary-transfer", "ordinary", "codex-draft"),
            ("bound-by-subscription", "other-host", None),
            ("bound-by-draft", None, "agy-draft"),
        ):
            connection.execute(transfer_sql, (transfer, subscription, draft, ROUTE, timestamp, timestamp))

    assert switch_host_ledger(database, 6)["host_mode"] == "parked"
    with closing(sqlite3.connect(database)) as connection, connection:
        statements = [
            (draft_sql, ("later", "other-host", ROUTE, timestamp, timestamp, timestamp)),
            ("UPDATE outbound_drafts SET state='APPROVED' WHERE draft_id='agy-draft'", ()),
            ("DELETE FROM outbound_drafts WHERE draft_id='agy-draft'", ()),
            (transfer_sql, ("later", "other-host", None, ROUTE, timestamp, timestamp)),
            (transfer_sql, ("later", None, "agy-draft", ROUTE, timestamp, timestamp)),
            ("UPDATE attachment_transfers SET subscription_id='ordinary' WHERE transfer_id='bound-by-subscription'", ()),
            ("UPDATE attachment_transfers SET draft_id=NULL WHERE transfer_id='bound-by-draft'", ()),
            ("UPDATE attachment_transfers SET draft_id='agy-draft' WHERE transfer_id='ordinary-transfer'", ()),
            ("DELETE FROM attachment_transfers WHERE transfer_id='bound-by-draft'", ()),
        ]
        for statement, params in statements:
            with pytest.raises(sqlite3.IntegrityError, match="protected in v6"):
                connection.execute(statement, params)
        connection.execute("UPDATE outbound_drafts SET updated_at='legacy' WHERE draft_id='codex-draft'")
        connection.execute("UPDATE attachment_transfers SET updated_at='legacy' WHERE transfer_id='ordinary-transfer'")

    EventLedger(database)
    assert switch_host_ledger(database, 7)["host_mode"] == "native"
    assert _query(database, "SELECT state FROM outbound_drafts WHERE draft_id='agy-draft'") == [("PREPARED",)]
    assert _query(database, "SELECT updated_at FROM outbound_drafts WHERE draft_id='codex-draft'") == [("legacy",)]
    assert _query(database, "SELECT draft_id,updated_at FROM attachment_transfers WHERE transfer_id='ordinary-transfer'") == [("codex-draft", "legacy")]
    assert _query(database, "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'release_v6_protect_%'") == []
    assert _query(database, "PRAGMA integrity_check") == [("ok",)]


def test_downgrade_refuses_a_permanently_blocked_codex_document_wake(tmp_path: Path) -> None:
    database = tmp_path / "blocked.sqlite3"
    ledger = EventLedger(database)
    store = DocumentMonitorStore(ledger)
    _register_monitor(store)
    store.register_subscription(MONITOR, CONVERSATION, 1, subscription_id="doc-codex")
    _change(store, "blocked-codex", 0)
    store.promote_ready(START + timedelta(minutes=6))
    wake = store.get_active_wake("doc-codex")["wake_id"]
    store.block_wake_notification(wake)
    before = ledger_state(database, ROUTE)
    with pytest.raises(sqlite3.DatabaseError, match="would retry a permanently blocked Codex document wake"):
        switch_host_ledger(database, 6)
    assert ledger_state(database, ROUTE) == before
    assert store.list_wakes_for_notification() == []


def test_failed_parking_rolls_back_both_tables_and_the_version(tmp_path: Path) -> None:
    database = tmp_path / "not-parked.sqlite3"
    ledger = EventLedger(database)
    store = DocumentMonitorStore(ledger)
    ledger.register_route(ROUTE, profile="synthetic", state="active")
    ledger.register_subscription(ROUTE, CONVERSATION, 2, subscription_id="wx-agy", target_host="antigravity")
    _register_monitor(store)
    store.register_subscription(MONITOR, CONVERSATION, 2, subscription_id="doc-agy", target_host="antigravity")
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.execute(
            "CREATE TRIGGER release_v6_protect_tdocs_monitor_subscriptions_insert "
            "BEFORE INSERT ON tdocs_monitor_subscriptions BEGIN SELECT 1; END"
        )
    before = ledger_state(database, ROUTE)
    with pytest.raises(sqlite3.DatabaseError, match="already exists"):
        switch_host_ledger(database, 6)
    assert ledger_state(database, ROUTE) == before
    assert ledger.get_subscription("wx-agy")["state"] == store.get_subscription("doc-agy")["state"] == "active"
    assert _query(database, "SELECT name FROM sqlite_master WHERE type='table' AND name=?", (PARKING_TABLE,)) == []


if __name__ == "__main__":
    print(json.dumps(_old_fixture(sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3]))))
