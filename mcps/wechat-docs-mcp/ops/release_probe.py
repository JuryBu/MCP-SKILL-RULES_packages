from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import os
import sqlite3
from contextlib import closing
from importlib.metadata import PackageNotFoundError, version as distribution_version
from pathlib import Path
from typing import Any


ACTIVE_WAKE_STATES = ("prepared", "submitted", "unknown")
PARKING_TABLE = "release_v6_parked_subscriptions"
HOST_SUBSCRIPTIONS = {
    "subscriptions": ("route_id", "event_deliveries", "subscription_wakes", "subscription_notification_attempts", "outbound_drafts"),
    "tdocs_monitor_subscriptions": ("monitor_id", "tdocs_batch_deliveries", "tdocs_subscription_wakes"),
}
DRAFT_OWNED_TABLES = ("attachment_transfers", "outbound_verifications", "outbound_attachment_verifications")
BRIDGE_FILES = (
    "antigravity-wake-bridge.mjs",
    "vendor-manifest.json",
    "vendor/abort-signal.mjs",
    "vendor/contracts.mjs",
    "vendor/host-model-observation.mjs",
    "vendor/antigravity-summary-index.mjs",
    "vendor/transports/antigravity-ls.mjs",
)
HOST_COLUMN_DEFAULTS = {"target_host": "codex", "delivery_policy": "next_model_boundary"}
V6_REQUIRED_TABLES = {
    "schema_meta", "subscriptions", "event_deliveries", "subscription_wakes", "outbound_drafts",
    "outbound_verifications", "attachment_transfers", "document_change_batches",
    "document_change_items", "tdocs_monitors", "tdocs_monitor_subscriptions", "tdocs_monitor_batches",
    "tdocs_monitor_changes", "tdocs_batch_deliveries", "tdocs_subscription_wakes", "attachments",
    "outbound_attachment_verifications", "subscription_notification_attempts",
}


def connect_read_only(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    return connection


def _tables(connection: sqlite3.Connection) -> set[str]:
    return {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _schema_version(connection: sqlite3.Connection) -> int:
    row = connection.execute("SELECT value FROM schema_meta WHERE key='schema_version'").fetchone()
    if row is None:
        raise sqlite3.DatabaseError("ledger schema version marker is missing")
    return int(row[0])


def _v7_layout(connection: sqlite3.Connection, tables: set[str]) -> bool:
    host_columns: dict[str, dict[str, tuple[str, int, str | None]]] = {}
    for table in HOST_SUBSCRIPTIONS:
        host_columns[table] = {
            row[1]: (row[2], row[3], row[4])
            for row in connection.execute(f"PRAGMA table_info({table})")
            if row[1] in HOST_COLUMN_DEFAULTS
        }
    has_blocks = "tdocs_notification_blocks" in tables
    if not has_blocks and not any(host_columns.values()):
        return False
    expected = {name: ("TEXT", 1, f"'{value}'") for name, value in HOST_COLUMN_DEFAULTS.items()}
    if not has_blocks or any(columns != expected for columns in host_columns.values()):
        raise sqlite3.DatabaseError("ledger does not have the supported additive v7 layout")
    return True


def _parking_guards() -> dict[str, str]:
    guards = {}
    operations = (("INSERT", ("NEW",)), ("UPDATE", ("OLD", "NEW")), ("DELETE", ("OLD",)))
    for subscriptions, (scope_column, *children) in HOST_SUBSCRIPTIONS.items():
        for table in (subscriptions, *children):
            for action, references in operations:
                conditions = []
                for reference in references:
                    match = f"parent.subscription_id={reference}.subscription_id"
                    if table == subscriptions:
                        conditions.append(f"{reference}.target_host<>'codex'")
                        if reference == "OLD":
                            continue
                        match += (
                            f" OR (parent.{scope_column}={reference}.{scope_column} "
                            f"AND parent.conversation_id={reference}.conversation_id "
                            f"AND parent.generation={reference}.generation)"
                        )
                    conditions.append(
                        f"EXISTS(SELECT 1 FROM {subscriptions} parent WHERE ({match}) AND parent.target_host<>'codex')"
                    )
                name = f"release_v6_protect_{table}_{action.lower()}"
                guards[name] = (
                    f"CREATE TRIGGER {name} BEFORE {action} ON {table} WHEN {' OR '.join(conditions)} "
                    "BEGIN SELECT RAISE(ABORT, 'non-Codex subscription is protected in v6 mode'); END"
                )
    for table in DRAFT_OWNED_TABLES:
        for action, references in operations:
            conditions = [
                "EXISTS(SELECT 1 FROM outbound_drafts draft JOIN subscriptions parent USING(subscription_id) "
                f"WHERE draft.draft_id={reference}.draft_id AND parent.target_host<>'codex')"
                for reference in references
            ]
            if table == "attachment_transfers":
                conditions.extend(
                    "EXISTS(SELECT 1 FROM subscriptions parent "
                    f"WHERE parent.subscription_id={reference}.subscription_id AND parent.target_host<>'codex')"
                    for reference in references
                )
            name = f"release_v6_protect_{table}_{action.lower()}"
            guards[name] = (
                f"CREATE TRIGGER {name} BEFORE {action} ON {table} WHEN {' OR '.join(conditions)} "
                "BEGIN SELECT RAISE(ABORT, 'non-Codex subscription is protected in v6 mode'); END"
            )
    return guards


def _parking_rows(
    connection: sqlite3.Connection, tables: set[str]
) -> dict[str, dict[str, tuple[int, str]]]:
    if PARKING_TABLE not in tables:
        return {}
    guards = _parking_guards()
    actual_guards = {
        row[0]: row[1]
        for row in connection.execute("SELECT name,sql FROM sqlite_master WHERE type='trigger'")
        if row[0] in guards
    }
    if actual_guards != guards:
        raise sqlite3.DatabaseError("v6 parking protection is incomplete")
    parked: dict[str, dict[str, tuple[int, str]]] = {table: {} for table in HOST_SUBSCRIPTIONS}
    for table, subscription_id, generation, original_state in connection.execute(
        f"SELECT subscription_table,subscription_id,generation,original_state FROM {PARKING_TABLE}"
    ):
        if table not in parked or original_state != "active":
            raise sqlite3.DatabaseError("invalid subscription parking record")
        parked[table][subscription_id] = (generation, original_state)
    for table, records in parked.items():
        rows = {
            row[0]: (row[1], row[2])
            for row in connection.execute(
                f"SELECT subscription_id,generation,state FROM {table} WHERE target_host<>'codex'"
            )
        }
        if any(state == "active" for _, state in rows.values()) or any(
            rows.get(subscription_id) != (generation, "paused")
            for subscription_id, (generation, _) in records.items()
        ):
            raise sqlite3.DatabaseError("parked subscriptions no longer match the live ledger")
    return parked


def switch_host_ledger(path: Path, target_schema: int) -> dict[str, object]:
    """Only the drained release manager may change the v6 compatibility mode."""
    if target_schema not in (6, 7):
        raise ValueError("only the v6/v7 host transition is supported")
    connection = sqlite3.connect(f"{path.resolve().as_uri()}?mode=rw", uri=True, timeout=30)
    try:
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("BEGIN IMMEDIATE")
        with connection:
            tables = _tables(connection)
            version = _schema_version(connection)
            if not V6_REQUIRED_TABLES.issubset(tables) or not any(
                row[1] == "context_read_capability" for row in connection.execute("PRAGMA table_info(subscriptions)")
            ):
                raise sqlite3.DatabaseError("legacy v6 would try to migrate the ledger; its required layout is incomplete")
            extended = _v7_layout(connection, tables)
            parked = _parking_rows(connection, tables)
            if connection.execute(
                "SELECT 1 FROM outbound_drafts WHERE state='EXECUTING' LIMIT 1"
            ).fetchone():
                raise sqlite3.DatabaseError("ledger has an in-flight outbound execution; drain before switching")
            if not extended and (version, target_schema) == (6, 6) and not parked:
                return {"schema_version": 6, "host_mode": "native", "parked": {}}
            if not extended or version not in (6, 7):
                raise sqlite3.DatabaseError("host switching needs the supported v6/v7 ledger")
            if version == 6 and not parked:
                raise sqlite3.DatabaseError("v6 marker on v7 tables without the parking protections")
            guards = _parking_guards()
            if target_schema == 6:
                if connection.execute(
                    """
                    SELECT 1 FROM tdocs_notification_blocks b
                    JOIN tdocs_subscription_wakes w USING(wake_id)
                    JOIN tdocs_monitor_subscriptions s USING(subscription_id)
                    WHERE s.target_host='codex' AND w.state IN ('prepared','unknown') LIMIT 1
                    """
                ).fetchone():
                    raise sqlite3.DatabaseError("v6 would retry a permanently blocked Codex document wake")
                if not parked:
                    connection.execute(
                        f"""
                        CREATE TABLE {PARKING_TABLE}(
                          subscription_table TEXT NOT NULL,
                          subscription_id TEXT NOT NULL,
                          generation INTEGER NOT NULL,
                          original_state TEXT NOT NULL CHECK(original_state='active'),
                          PRIMARY KEY(subscription_table,subscription_id)
                        )
                        """
                    )
                    for table in HOST_SUBSCRIPTIONS:
                        connection.execute(
                            f"""
                            INSERT INTO {PARKING_TABLE}
                            SELECT ?,subscription_id,generation,state FROM {table}
                            WHERE target_host<>'codex' AND state='active'
                            """,
                            (table,),
                        )
                        connection.execute(
                            f"UPDATE {table} SET state='paused' WHERE target_host<>'codex' AND state='active'"
                        )
                    for sql in guards.values():
                        connection.execute(sql)
                    parked = _parking_rows(connection, _tables(connection))
                connection.execute("UPDATE schema_meta SET value='6' WHERE key='schema_version'")
            else:
                if version != 7:
                    raise sqlite3.DatabaseError("start the v7 package with polling disabled before unparking")
                if parked:
                    for name in guards:
                        connection.execute(f"DROP TRIGGER {name}")
                    for table, records in parked.items():
                        connection.executemany(
                            f"UPDATE {table} SET state=? WHERE subscription_id=? AND generation=?",
                            ((state, subscription_id, generation) for subscription_id, (generation, state) in records.items()),
                        )
                    connection.execute(f"DROP TABLE {PARKING_TABLE}")
            return {
                "schema_version": target_schema,
                "host_mode": "parked" if target_schema == 6 else "native",
                "parked" if target_schema == 6 else "restored": {
                    table: len(records) for table, records in parked.items()
                },
            }
    finally:
        connection.close()


def _business_state_sha256(
    connection: sqlite3.Connection,
    tables: set[str],
    parked: dict[str, dict[str, tuple[int, str]]],
) -> str:
    normalized: dict[str, list[dict[str, object]]] = {"tdocs_notification_blocks": []}
    for table in sorted(
        name for name in tables if name not in ("schema_meta", PARKING_TABLE) and not name.startswith("sqlite_")
    ):
        columns = [
            str(row[1])
            for row in connection.execute(f"PRAGMA table_info([{table}])").fetchall()
        ]
        records: list[dict[str, object]] = []
        for row in connection.execute(f"SELECT * FROM [{table}]").fetchall():
            record: dict[str, object] = {}
            for column in columns:
                value = row[column]
                record[column] = (
                    {"base64": base64.b64encode(value).decode("ascii")}
                    if isinstance(value, bytes)
                    else value
                )
            if table == "subscriptions" and "context_read_capability" not in record:
                record["context_read_capability"] = 0
            if table in HOST_SUBSCRIPTIONS:
                for column, default in HOST_COLUMN_DEFAULTS.items():
                    record.setdefault(column, default)
                original = parked.get(table, {}).get(row["subscription_id"])
                if original is not None:
                    record["state"] = original[1]
            records.append(record)
        records.sort(
            key=lambda item: json.dumps(
                item,
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
            )
        )
        normalized[table] = records
    serialized = json.dumps(
        normalized,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(serialized).hexdigest()


def ledger_state(path: Path, route_id: str) -> dict[str, object]:
    connection = connect_read_only(path)
    try:
        connection.execute("BEGIN")
        tables = _tables(connection)
        if {"subscriptions", "event_deliveries", "subscription_wakes"}.issubset(tables):
            schema_version = 2
            if "schema_meta" in tables:
                row = connection.execute(
                    "SELECT value FROM schema_meta WHERE key='schema_version'"
                ).fetchone()
                if row is not None:
                    schema_version = int(row["value"])
            parked = _parking_rows(connection, tables)
            if schema_version in (6, 7):
                extended = _v7_layout(connection, tables)
                if (schema_version == 7 and not extended) or (schema_version == 6 and extended and not parked):
                    raise sqlite3.DatabaseError("ledger schema marker and host layout disagree")
            return {
                "schema_version": schema_version,
                "host_mode": "parked" if parked else "native",
                "executing_drafts": connection.execute(
                    "SELECT COUNT(*) FROM outbound_drafts WHERE state='EXECUTING'"
                ).fetchone()[0] if "outbound_drafts" in tables else 0,
                "business_state_sha256": _business_state_sha256(connection, tables, parked),
                "routes": connection.execute("SELECT COUNT(*) FROM routes").fetchone()[0],
                "events_total": connection.execute("SELECT COUNT(*) FROM events").fetchone()[0],
                "subscriptions_total": connection.execute("SELECT COUNT(*) FROM subscriptions").fetchone()[0],
                "pending_total": connection.execute(
                    "SELECT COUNT(*) FROM event_deliveries WHERE state='PENDING'"
                ).fetchone()[0],
                "pending_subscriptions_total": connection.execute(
                    "SELECT COUNT(DISTINCT subscription_id) FROM event_deliveries WHERE state='PENDING'"
                ).fetchone()[0],
                "wakes_total": connection.execute("SELECT COUNT(*) FROM subscription_wakes").fetchone()[0],
                "active_wakes_total": connection.execute(
                    "SELECT COUNT(*) FROM subscription_wakes WHERE state IN (?,?,?)",
                    ACTIVE_WAKE_STATES,
                ).fetchone()[0],
                "expected_legacy_subscriptions": connection.execute(
                    "SELECT COUNT(*) FROM routes WHERE TRIM(conversation_id)<>''"
                ).fetchone()[0],
                "events": connection.execute(
                    "SELECT COUNT(*) FROM events WHERE route_id=?", (route_id,)
                ).fetchone()[0],
                "subscriptions": connection.execute(
                    "SELECT COUNT(*) FROM subscriptions WHERE route_id=?", (route_id,)
                ).fetchone()[0],
                "pending": connection.execute(
                    """
                    SELECT COUNT(*) FROM event_deliveries
                    JOIN subscriptions USING(subscription_id)
                    WHERE subscriptions.route_id=? AND event_deliveries.state='PENDING'
                    """,
                    (route_id,),
                ).fetchone()[0],
                "pending_subscriptions": connection.execute(
                    """
                    SELECT COUNT(DISTINCT event_deliveries.subscription_id) FROM event_deliveries
                    JOIN subscriptions USING(subscription_id)
                    WHERE subscriptions.route_id=? AND event_deliveries.state='PENDING'
                    """,
                    (route_id,),
                ).fetchone()[0],
                "wakes": connection.execute(
                    """
                    SELECT COUNT(*) FROM subscription_wakes
                    JOIN subscriptions USING(subscription_id)
                    WHERE subscriptions.route_id=?
                    """,
                    (route_id,),
                ).fetchone()[0],
                "active_wakes": connection.execute(
                    """
                    SELECT COUNT(*) FROM subscription_wakes
                    JOIN subscriptions USING(subscription_id)
                    WHERE subscriptions.route_id=? AND subscription_wakes.state IN (?,?,?)
                    """,
                    (route_id, *ACTIVE_WAKE_STATES),
                ).fetchone()[0],
            }
        route_columns = {
            row[1] for row in connection.execute("PRAGMA table_info(routes)").fetchall()
        } if "routes" in tables else set()
        expected_legacy_subscriptions = (
            connection.execute(
                "SELECT COUNT(*) FROM routes WHERE TRIM(conversation_id)<>''"
            ).fetchone()[0]
            if "conversation_id" in route_columns
            else 0
        )
        route_subscription_expected = (
            connection.execute(
                "SELECT COUNT(*) FROM routes WHERE route_id=? AND TRIM(conversation_id)<>''",
                (route_id,),
            ).fetchone()[0]
            if "conversation_id" in route_columns
            else 0
        )
        pending_subscriptions_total = (
            connection.execute(
                """
                SELECT COUNT(DISTINCT events.route_id) FROM events
                JOIN routes USING(route_id)
                WHERE events.acked_at IS NULL AND TRIM(routes.conversation_id)<>''
                """
            ).fetchone()[0]
            if "conversation_id" in route_columns
            else 0
        )
        return {
            "schema_version": 1,
            "routes": connection.execute("SELECT COUNT(*) FROM routes").fetchone()[0]
            if "routes" in tables else 0,
            "events_total": connection.execute("SELECT COUNT(*) FROM events").fetchone()[0],
            "subscriptions_total": 0,
            "pending_total": connection.execute(
                "SELECT COUNT(*) FROM events WHERE acked_at IS NULL"
            ).fetchone()[0],
            "pending_subscriptions_total": pending_subscriptions_total,
            "wakes_total": connection.execute("SELECT COUNT(*) FROM wakes").fetchone()[0],
            "active_wakes_total": connection.execute(
                "SELECT COUNT(*) FROM wakes WHERE state IN (?,?,?)", ACTIVE_WAKE_STATES
            ).fetchone()[0],
            "expected_legacy_subscriptions": expected_legacy_subscriptions,
            "events": connection.execute(
                "SELECT COUNT(*) FROM events WHERE route_id=?", (route_id,)
            ).fetchone()[0],
            "subscriptions": 0,
            "route_subscription_expected": route_subscription_expected,
            "pending": connection.execute(
                "SELECT COUNT(*) FROM events WHERE route_id=? AND acked_at IS NULL",
                (route_id,),
            ).fetchone()[0],
            "pending_subscriptions": 1
            if route_subscription_expected
            and connection.execute(
                "SELECT 1 FROM events WHERE route_id=? AND acked_at IS NULL LIMIT 1",
                (route_id,),
            ).fetchone()
            else 0,
            "wakes": connection.execute(
                "SELECT COUNT(*) FROM wakes WHERE route_id=?", (route_id,)
            ).fetchone()[0],
            "active_wakes": connection.execute(
                "SELECT COUNT(*) FROM wakes WHERE route_id=? AND state IN (?,?,?)",
                (route_id, *ACTIVE_WAKE_STATES),
            ).fetchone()[0],
        }
    finally:
        connection.close()


def backup_ledger(source: Path, destination: Path) -> dict[str, object]:
    if any(Path(f"{destination}{suffix}").exists() for suffix in ("", "-wal", "-shm", "-journal")):
        raise FileExistsError(f"ledger copy requires an unused destination: {destination}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open("xb"):
        pass
    with closing(connect_read_only(source)) as source_connection, closing(sqlite3.connect(destination)) as target_connection:
        source_connection.backup(target_connection)
        integrity = target_connection.execute("PRAGMA integrity_check").fetchone()[0]
        if integrity != "ok":
            raise sqlite3.DatabaseError(f"ledger backup integrity failed: {integrity}")
    return {"backup": str(destination.resolve()), "integrity": "ok", "bytes": destination.stat().st_size}


def restore_ledger(source: Path, destination: Path) -> dict[str, object]:
    if not source.is_file():
        raise FileNotFoundError(f"ledger backup does not exist: {source}")
    copied = backup_ledger(source, destination)
    return {
        "source": str(source.resolve()),
        "destination": copied["backup"],
        "integrity": copied["integrity"],
        "bytes": copied["bytes"],
    }


async def call_mcp_tool(url: str, name: str, arguments: dict[str, Any], timeout: float) -> dict[str, Any]:
    from mcp import ClientSession
    from mcp.client.streamable_http import streamable_http_client

    async with streamable_http_client(url) as (read_stream, write_stream):
        async with ClientSession(read_stream, write_stream) as session:
            await session.initialize()
            result = await session.call_tool(name, arguments, read_timeout_seconds=timeout)
    payload = result.model_dump(mode="json")
    return {
        "tool": name,
        "is_error": bool(payload.get("is_error", False)),
        "structured_content": payload.get("structured_content"),
        "result_type": payload.get("result_type"),
    }


def parse_arguments(argument_json: str, argument_base64: str) -> dict[str, Any]:
    raw = argument_json
    if argument_base64:
        raw = base64.b64decode(argument_base64, validate=True).decode("utf-8")
    arguments = json.loads(raw)
    if not isinstance(arguments, dict):
        raise TypeError("MCP tool arguments must be a JSON object")
    return arguments


def create_fixture(path: Path, route_id: str) -> dict[str, int]:
    if path.exists():
        raise FileExistsError(f"fixture ledger already exists: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path)
    try:
        connection.executescript(
            """
            CREATE TABLE events(
              event_id TEXT PRIMARY KEY,
              route_id TEXT NOT NULL,
              acked_at TEXT
            );
            CREATE TABLE wakes(
              wake_id TEXT PRIMARY KEY,
              route_id TEXT NOT NULL,
              state TEXT NOT NULL
            );
            """
        )
        connection.execute(
            "INSERT INTO events VALUES(?,?,?)",
            ("event-fixture", route_id, "2026-08-09T00:00:00+00:00"),
        )
        connection.execute(
            "INSERT INTO wakes VALUES(?,?,?)",
            ("wake-fixture", route_id, "closed"),
        )
        connection.commit()
    finally:
        connection.close()
    return ledger_state(path, route_id)


def create_release_v1_fixture(path: Path, route_id: str) -> dict[str, int]:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        raise FileExistsError(f"fixture ledger already exists: {path}")
    connection = sqlite3.connect(path)
    try:
        connection.executescript(
            """
            CREATE TABLE routes(
              route_id TEXT PRIMARY KEY,generation INTEGER NOT NULL,conversation_id TEXT NOT NULL,
              profile TEXT NOT NULL,identity_sha256 TEXT NOT NULL,state TEXT NOT NULL,
              created_at TEXT NOT NULL,updated_at TEXT NOT NULL,baseline_local_id INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE events(
              event_id TEXT PRIMARY KEY,route_id TEXT NOT NULL,generation INTEGER NOT NULL,
              source_fingerprint TEXT NOT NULL,occurred_at TEXT,observed_at TEXT NOT NULL,
              event_type TEXT NOT NULL,payload_json TEXT NOT NULL,sensitivity TEXT NOT NULL,
              acked_at TEXT,UNIQUE(route_id,source_fingerprint)
            );
            CREATE TABLE wakes(
              wake_id TEXT PRIMARY KEY,route_id TEXT NOT NULL,generation INTEGER NOT NULL,
              created_at TEXT NOT NULL,client_user_message_id TEXT NOT NULL,state TEXT NOT NULL
            );
            CREATE TABLE drafts(
              draft_id TEXT PRIMARY KEY,route_id TEXT NOT NULL,kind TEXT NOT NULL,payload_json TEXT NOT NULL,
              content_sha256 TEXT NOT NULL,expires_at TEXT NOT NULL,state TEXT NOT NULL,
              owner_authorization_refs_json TEXT,dedupe_key TEXT UNIQUE,created_at TEXT NOT NULL,updated_at TEXT NOT NULL
            );
            CREATE TABLE deliveries(
              delivery_id TEXT PRIMARY KEY,origin_transport TEXT NOT NULL,dedupe_key TEXT NOT NULL,
              trace_id TEXT NOT NULL,hop_count INTEGER NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,
              UNIQUE(origin_transport,dedupe_key)
            );
            """
        )
        now = "2026-08-09T00:00:00+00:00"
        connection.execute(
            "INSERT INTO routes VALUES(?,?,?,?,?,?,?,?,?)",
            (route_id, 1, "conversation-fixture", "fixture", "identity-fixture", "active", now, now, 0),
        )
        connection.execute(
            "INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?)",
            (
                "event-fixture",
                route_id,
                1,
                "fingerprint-fixture",
                None,
                now,
                "text",
                "{}",
                "normal",
                None,
            ),
        )
        connection.execute(
            "INSERT INTO wakes VALUES(?,?,?,?,?,?)",
            ("wake-fixture", route_id, 1, now, "client-fixture", "prepared"),
        )
        connection.commit()
    finally:
        connection.close()
    return ledger_state(path, route_id)


def create_v2_fixture(path: Path, route_id: str) -> dict[str, int]:
    from wechat_docs_mcp.ledger import EventLedger

    ledger = EventLedger(path)
    ledger.register_route(route_id, profile="fixture", state="active")
    ledger.register_subscription(
        route_id,
        "conversation-fixture",
        1,
        subscription_id="subscription-fixture",
    )
    ledger.ingest_event(route_id, "fingerprint-fixture", "text", {"text": "synthetic"})
    connection = sqlite3.connect(path)
    try:
        for table in (
            "tdocs_notification_blocks",
            "tdocs_subscription_wakes",
            "tdocs_batch_deliveries",
            "tdocs_monitor_changes",
            "tdocs_monitor_batches",
            "tdocs_monitor_subscriptions",
            "tdocs_monitors",
        ):
            connection.execute(f"DROP TABLE IF EXISTS {table}")
        connection.execute("UPDATE schema_meta SET value='2' WHERE key='schema_version'")
        connection.commit()
    finally:
        connection.close()
    return ledger_state(path, route_id)


def create_v6_fixture(path: Path, route_id: str) -> dict[str, object]:
    from wechat_docs_mcp.ledger import EventLedger
    from wechat_docs_mcp.schema import SCHEMA_VERSION

    ledger = EventLedger(path)
    ledger.register_route(route_id, profile="fixture", state="active")
    ledger.register_subscription(route_id, "conversation-fixture", 1, subscription_id="subscription-fixture")
    ledger.ingest_event(route_id, "first-fixture", "text", {"text": "synthetic"})
    if SCHEMA_VERSION == 7:
        ledger.register_subscription(
            route_id, "conversation-fixture", 2, subscription_id="antigravity-fixture", target_host="antigravity"
        )
        ledger.ingest_event(route_id, "second-fixture", "text", {"text": "synthetic"})
    switch_host_ledger(path, 6)
    return ledger_state(path, route_id)


def migrate_ledger(path: Path, route_id: str) -> dict[str, object]:
    from wechat_docs_mcp.ledger import EventLedger

    EventLedger(path)
    return ledger_state(path, route_id)


def package_info(expected_root: Path) -> dict[str, object]:
    import wechat_docs_mcp
    from wechat_docs_mcp.schema import SCHEMA_VERSION
    from wechat_docs_mcp.server import mcp

    module_path = Path(wechat_docs_mcp.__file__).resolve()
    release_root = expected_root.resolve()
    bridge_root = module_path.parent / "antigravity_bridge"
    missing_bridge_files = [
        relative for relative in BRIDGE_FILES
        if not (bridge_root / relative).is_file()
        or not (bridge_root / relative).resolve().is_relative_to(bridge_root)
    ]
    try:
        package_version = distribution_version("wechat-docs-mcp")
    except PackageNotFoundError:
        package_version = None
    return {
        "inside_release": module_path.is_relative_to(release_root),
        "module_path": str(module_path),
        "tool_count": len(mcp._tool_manager._tools),
        "ledger_schema_version": SCHEMA_VERSION,
        "package_version": package_version,
        "antigravity_bridge_available": not missing_bridge_files,
        "missing_bridge_files": missing_bridge_files,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="action", required=True)

    state_parser = subparsers.add_parser("ledger-state")
    state_parser.add_argument("--ledger", type=Path, required=True)
    state_parser.add_argument("--route-id", required=True)

    fixture_parser = subparsers.add_parser("create-fixture")
    fixture_parser.add_argument("--ledger", type=Path, required=True)
    fixture_parser.add_argument("--route-id", required=True)

    release_v1_fixture_parser = subparsers.add_parser("create-release-v1-fixture")
    release_v1_fixture_parser.add_argument("--ledger", type=Path, required=True)
    release_v1_fixture_parser.add_argument("--route-id", required=True)

    v2_fixture_parser = subparsers.add_parser("create-v2-fixture")
    v2_fixture_parser.add_argument("--ledger", type=Path, required=True)
    v2_fixture_parser.add_argument("--route-id", required=True)

    v6_fixture_parser = subparsers.add_parser("create-v6-fixture")
    v6_fixture_parser.add_argument("--ledger", type=Path, required=True)
    v6_fixture_parser.add_argument("--route-id", required=True)

    host_switch_parser = subparsers.add_parser("switch-host-ledger")
    host_switch_parser.add_argument("--ledger", type=Path, required=True)
    host_switch_parser.add_argument("--target-schema", type=int, choices=(6, 7), required=True)

    migrate_parser = subparsers.add_parser("migrate-ledger")
    migrate_parser.add_argument("--ledger", type=Path, required=True)
    migrate_parser.add_argument("--route-id", required=True)

    package_parser = subparsers.add_parser("package-info")
    package_parser.add_argument("--expected-root", type=Path, required=True)

    backup_parser = subparsers.add_parser("backup-ledger")
    backup_parser.add_argument("--source", type=Path, required=True)
    backup_parser.add_argument("--destination", type=Path, required=True)

    restore_parser = subparsers.add_parser("restore-ledger")
    restore_parser.add_argument("--source", type=Path, required=True)
    restore_parser.add_argument("--destination", type=Path, required=True)

    call_parser = subparsers.add_parser("mcp-call")
    call_parser.add_argument("--url", required=True)
    call_parser.add_argument("--name", required=True)
    call_parser.add_argument("--arguments-json", default="{}")
    call_parser.add_argument("--arguments-base64", default="")
    call_parser.add_argument("--timeout", type=float, default=30.0)

    args = parser.parse_args()
    if args.action == "ledger-state":
        result = ledger_state(args.ledger, args.route_id)
    elif args.action == "create-fixture":
        result = create_fixture(args.ledger, args.route_id)
    elif args.action == "create-release-v1-fixture":
        result = create_release_v1_fixture(args.ledger, args.route_id)
    elif args.action == "create-v2-fixture":
        result = create_v2_fixture(args.ledger, args.route_id)
    elif args.action == "create-v6-fixture":
        result = create_v6_fixture(args.ledger, args.route_id)
    elif args.action == "switch-host-ledger":
        result = switch_host_ledger(args.ledger, args.target_schema)
    elif args.action == "migrate-ledger":
        result = migrate_ledger(args.ledger, args.route_id)
    elif args.action == "package-info":
        result = package_info(args.expected_root)
    elif args.action == "backup-ledger":
        result = backup_ledger(args.source, args.destination)
    elif args.action == "restore-ledger":
        result = restore_ledger(args.source, args.destination)
    else:
        arguments = parse_arguments(args.arguments_json, args.arguments_base64)
        result = asyncio.run(call_mcp_tool(args.url, args.name, arguments, args.timeout))
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
