from __future__ import annotations

import hashlib
import json
import re
import secrets
import sqlite3
import unicodedata
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator, Sequence

from .antigravity_authorization import OwnerSourceError, exact_utc_instant, verify_native_owner_reference
from .antigravity_bridge_client import AntigravityBridgeClient
from .delivery_target import validate_delivery_target
from .schema import SCHEMA_VERSION, ensure_schema, legacy_subscription_id


ACTIVE_WAKE_STATES = ("prepared", "submitted", "unknown")
OUTBOUND_STATES = {
    "PREPARED",
    "APPROVED",
    "EXECUTING",
    "SEND_ATTEMPTED",
    "VERIFIED",
    "FAILED",
    "UNKNOWN",
}


class LedgerError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def payload_sha256(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def _is_sha256_hex(value: str) -> bool:
    normalized = value.strip().casefold()
    return len(normalized) == 64 and all(character in "0123456789abcdef" for character in normalized)


def route_identity_sha256(owner_account_key: str, username: str, chat_type: str) -> str:
    owner_account_key, username, chat_type = normalize_route_identity(
        owner_account_key, username, chat_type
    )
    return payload_sha256(
        {
            "owner_account_key": owner_account_key,
            "username": username,
            "chat_type": chat_type,
        }
    )


def normalize_route_identity(owner_account_key: str, username: str, chat_type: str) -> tuple[str, str, str]:
    return (
        unicodedata.normalize("NFC", owner_account_key.strip()),
        unicodedata.normalize("NFC", username.strip()),
        chat_type.strip().casefold(),
    )


def _parse_datetime(value: str) -> datetime:
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise LedgerError("TIMEZONE_REQUIRED", "时间必须包含时区")
    return parsed


def _parse_owner_instant(
    value: str, *, code: str = "INVALID_TIMESTAMP"
) -> tuple[datetime, int]:
    try:
        return exact_utc_instant(value)
    except (TypeError, ValueError, OverflowError) as error:
        if not isinstance(value, str) or re.search(r"[.,][0-9]{7,}", value):
            raise LedgerError(code, "时间格式无效、缺少时区或精度不受支持") from error
    try:
        parsed = _parse_datetime(value).astimezone(timezone.utc)
    except (TypeError, ValueError, OverflowError, LedgerError) as error:
        raise LedgerError(code, "时间格式无效或缺少时区") from error
    return parsed.replace(microsecond=0), parsed.microsecond * 1000


class EventLedger:
    def __init__(self, path: str | Path, *, read_only: bool = False) -> None:
        self.path = Path(path)
        self.read_only = read_only
        if read_only:
            if not self.path.is_file():
                raise LedgerError("LEDGER_NOT_READY", "事件账本尚未初始化")
            connection = sqlite3.connect(
                f"{self.path.resolve().as_uri()}?mode=ro",
                uri=True,
                timeout=30,
            )
            try:
                version = connection.execute(
                    "SELECT value FROM schema_meta WHERE key='schema_version'"
                ).fetchone()
            except sqlite3.Error as error:
                raise LedgerError("LEDGER_SCHEMA_NOT_READY", "事件账本 schema 不可用") from error
            finally:
                connection.close()
            if version is None or int(version[0]) != SCHEMA_VERSION:
                raise LedgerError(
                    "LEDGER_SCHEMA_NOT_READY",
                    "事件账本必须先由服务启动流程完成 schema 迁移",
                )
            self.migration = {
                "schema_version": SCHEMA_VERSION,
                "migrated": False,
                "backup_path": None,
                "read_only": True,
            }
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.migration = ensure_schema(self.path)

    def _connect(self) -> sqlite3.Connection:
        if self.read_only:
            connection = sqlite3.connect(
                f"{self.path.resolve().as_uri()}?mode=ro",
                uri=True,
                timeout=30,
                isolation_level=None,
            )
        else:
            connection = sqlite3.connect(self.path, timeout=30, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys=ON")
        if not self.read_only:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("PRAGMA synchronous=FULL")
        return connection

    @contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        if self.read_only:
            raise LedgerError("LEDGER_READ_ONLY", "只读事件账本不允许事务写入")
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            yield connection
            connection.execute("COMMIT")
        except Exception:
            connection.execute("ROLLBACK")
            raise
        finally:
            connection.close()

    @staticmethod
    def _create_logical_wake(
        connection: sqlite3.Connection,
        subscription_id: str,
        generation: int,
        created_at: str,
    ) -> sqlite3.Row:
        wake_id = str(uuid.uuid4())
        connection.execute(
            "INSERT INTO subscription_wakes VALUES(?,?,?,?,?,'prepared')",
            (wake_id, subscription_id, generation, created_at, str(uuid.uuid4())),
        )
        return connection.execute(
            "SELECT * FROM subscription_wakes WHERE wake_id=?", (wake_id,)
        ).fetchone()

    def schema_info(self) -> dict[str, Any]:
        connection = self._connect()
        try:
            values = {
                row["key"]: row["value"]
                for row in connection.execute("SELECT key,value FROM schema_meta")
            }
        finally:
            connection.close()
        return {
            "schema_version": int(values.get("schema_version", SCHEMA_VERSION)),
            "migrated_at": values.get("migrated_at"),
            "legacy_backup_name": values.get("legacy_backup_name"),
        }

    def backup_to(self, destination: str | Path) -> Path:
        target_path = Path(destination)
        target_path.parent.mkdir(parents=True, exist_ok=True)
        source = sqlite3.connect(self.path)
        try:
            target = sqlite3.connect(target_path)
            try:
                source.backup(target)
            finally:
                target.close()
        finally:
            source.close()
        return target_path

    def register_route(
        self,
        route_id: str,
        conversation_id: str = "",
        generation: int = 1,
        profile: str = "human",
        identity: dict[str, Any] | None = None,
        state: str = "enrolling",
        baseline_local_id: int = 0,
        *,
        owner_account_key: str = "",
        username: str = "",
        chat_type: str = "",
        display_title: str = "",
    ) -> dict[str, Any]:
        if generation < 1:
            raise LedgerError("INVALID_GENERATION", "generation 必须大于等于 1")
        identity = dict(identity or {})
        owner_account_key = owner_account_key or str(
            identity.get("ownerAccountKey") or identity.get("owner_account_key") or ""
        )
        username = username or str(identity.get("username") or "")
        chat_type = chat_type or str(identity.get("chat_type") or "")
        owner_account_key, username, chat_type = normalize_route_identity(
            owner_account_key, username, chat_type
        )
        display_title = display_title or str(identity.get("chat_name") or "")
        precise = bool(owner_account_key and username and chat_type)
        identity_hash = (
            route_identity_sha256(owner_account_key, username, chat_type)
            if precise
            else payload_sha256(identity)
        )
        now = utc_now()
        try:
            with self._transaction() as connection:
                connection.execute(
                    """
                    INSERT INTO routes(
                      route_id,generation,conversation_id,profile,identity_sha256,state,
                      baseline_local_id,created_at,updated_at,identity_version,
                      owner_account_key_sha256,username_sha256,chat_type,display_title
                    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """,
                    (
                        route_id,
                        generation,
                        conversation_id,
                        profile,
                        identity_hash,
                        state,
                        baseline_local_id,
                        now,
                        now,
                        2 if precise else 1,
                        hashlib.sha256(owner_account_key.encode("utf-8")).hexdigest() if precise else None,
                        hashlib.sha256(username.encode("utf-8")).hexdigest() if precise else None,
                        chat_type or None,
                        display_title or None,
                    ),
                )
                if conversation_id.strip():
                    current_event_seq = connection.execute(
                        "SELECT COALESCE(MAX(event_seq),0) FROM events"
                    ).fetchone()[0]
                    connection.execute(
                        """
                        INSERT INTO subscriptions(
                          subscription_id,route_id,conversation_id,generation,state,
                          baseline_event_seq,cursor_event_seq,listen_capability,send_capability,
                          context_read_capability,policy_ref,created_at,updated_at
                        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
                        """,
                        (
                            legacy_subscription_id(route_id, conversation_id, generation),
                            route_id,
                            conversation_id,
                            generation,
                            "active" if state == "active" else "paused",
                            current_event_seq,
                            current_event_seq,
                            1,
                            0,
                            0,
                            "legacy-register-route",
                            now,
                            now,
                        ),
                    )
        except sqlite3.IntegrityError as error:
            raise LedgerError("ROUTE_IDENTITY_CONFLICT", "route_id 或精确微信身份已登记") from error
        return self.get_route(route_id)

    def get_route(self, route_id: str) -> dict[str, Any]:
        connection = self._connect()
        try:
            row = connection.execute("SELECT * FROM routes WHERE route_id=?", (route_id,)).fetchone()
        finally:
            connection.close()
        if row is None:
            raise LedgerError("ROUTE_NOT_FOUND", f"route 不存在：{route_id}")
        return dict(row)

    def verify_or_upgrade_route_identity(
        self,
        route_id: str,
        legacy_identity: dict[str, Any],
        owner_account_key: str,
        username: str,
        chat_type: str,
        display_title: str = "",
    ) -> dict[str, Any]:
        owner_account_key, username, chat_type = normalize_route_identity(
            owner_account_key, username, chat_type
        )
        if not owner_account_key or not username or chat_type not in {"friend", "group"}:
            raise LedgerError("ROUTE_IDENTITY_INCOMPLETE", "精确 route 身份字段不完整")
        precise_hash = route_identity_sha256(owner_account_key, username, chat_type)
        with self._transaction() as connection:
            route = connection.execute("SELECT * FROM routes WHERE route_id=?", (route_id,)).fetchone()
            if route is None:
                raise LedgerError("ROUTE_NOT_FOUND", f"route 不存在：{route_id}")
            if route["identity_version"] >= 2:
                if route["identity_sha256"] != precise_hash:
                    raise LedgerError("ROUTE_IDENTITY_MISMATCH", "精确 route 身份与已登记指纹不一致")
                return dict(route)
            if route["identity_sha256"] != payload_sha256(legacy_identity):
                connection.execute(
                    "UPDATE routes SET state='quarantine',updated_at=? WHERE route_id=?",
                    (utc_now(), route_id),
                )
                raise LedgerError("ROUTE_IDENTITY_MISMATCH", "旧 route 身份校验失败，已进入 quarantine")
            try:
                connection.execute(
                    """
                    UPDATE routes
                    SET identity_sha256=?,identity_version=2,owner_account_key_sha256=?,
                        username_sha256=?,chat_type=?,display_title=?,updated_at=?
                    WHERE route_id=?
                    """,
                    (
                        precise_hash,
                        hashlib.sha256(owner_account_key.encode("utf-8")).hexdigest(),
                        hashlib.sha256(username.encode("utf-8")).hexdigest(),
                        chat_type,
                        display_title or None,
                        utc_now(),
                        route_id,
                    ),
                )
            except sqlite3.IntegrityError as error:
                raise LedgerError("ROUTE_IDENTITY_CONFLICT", "该精确微信会话已绑定到另一 route") from error
        return self.get_route(route_id)

    def recover_legacy_route_identity_from_events(
        self,
        route_id: str,
        expected_legacy_identity_sha256: str,
        owner_account_key: str,
        username: str,
        chat_type: str,
        display_title: str = "",
        *,
        verification_evidence_ref: str,
        verification_evidence_sha256: str,
        backup_sha256: str,
    ) -> dict[str, Any]:
        owner_account_key, username, chat_type = normalize_route_identity(
            owner_account_key, username, chat_type
        )
        expected_legacy_identity_sha256 = expected_legacy_identity_sha256.strip().casefold()
        if not _is_sha256_hex(expected_legacy_identity_sha256):
            raise LedgerError("LEGACY_ROUTE_HASH_REQUIRED", "必须提供当前账本中的旧 route 身份指纹")
        if (
            not verification_evidence_ref.strip()
            or not _is_sha256_hex(verification_evidence_sha256)
            or not _is_sha256_hex(backup_sha256)
        ):
            raise LedgerError("LEGACY_ROUTE_AUDIT_EVIDENCE_REQUIRED", "身份核验与账本备份证据不完整")
        if not owner_account_key or not username or chat_type not in {"friend", "group"}:
            raise LedgerError("ROUTE_IDENTITY_INCOMPLETE", "精确 route 身份字段不完整")
        is_group_username = username.endswith("@chatroom")
        if ":" in username or is_group_username != (chat_type == "group"):
            raise LedgerError("ROUTE_IDENTITY_INCOMPLETE", "route 类型与内部 username 格式不一致")

        precise_hash = route_identity_sha256(owner_account_key, username, chat_type)
        with self._transaction() as connection:
            route = connection.execute("SELECT * FROM routes WHERE route_id=?", (route_id,)).fetchone()
            if route is None:
                raise LedgerError("ROUTE_NOT_FOUND", f"route 不存在：{route_id}")
            if route["identity_version"] != 1:
                raise LedgerError("LEGACY_ROUTE_RECOVERY_NOT_APPLICABLE", "route 已具有精确身份")
            if route["state"] != "active":
                raise LedgerError("LEGACY_ROUTE_RECOVERY_REQUIRES_ACTIVE", "只允许恢复 active 的旧 route")
            if route["identity_sha256"] != expected_legacy_identity_sha256:
                raise LedgerError("LEGACY_ROUTE_HASH_MISMATCH", "旧 route 身份指纹已变化，拒绝恢复")

            expected_prefix = f"{username}:"
            fingerprint_count = 0
            for row in connection.execute(
                "SELECT source_fingerprint FROM events WHERE route_id=? ORDER BY event_seq,event_id",
                (route_id,),
            ):
                fingerprint_count += 1
                if not str(row["source_fingerprint"]).startswith(expected_prefix):
                    raise LedgerError(
                        "LEGACY_ROUTE_EVIDENCE_MISMATCH", "既有事件不支持该精确 route 身份"
                    )
            if fingerprint_count == 0:
                raise LedgerError("LEGACY_ROUTE_EVIDENCE_MISSING", "route 没有可用于恢复的既有事件")

            recovered_at = utc_now()
            try:
                connection.execute(
                    """
                    UPDATE routes
                    SET identity_sha256=?,identity_version=2,owner_account_key_sha256=?,
                        username_sha256=?,chat_type=?,display_title=?,updated_at=?
                    WHERE route_id=?
                    """,
                    (
                        precise_hash,
                        hashlib.sha256(owner_account_key.encode("utf-8")).hexdigest(),
                        hashlib.sha256(username.encode("utf-8")).hexdigest(),
                        chat_type,
                        display_title or None,
                        recovered_at,
                        route_id,
                    ),
                )
            except sqlite3.IntegrityError as error:
                raise LedgerError("ROUTE_IDENTITY_CONFLICT", "该精确微信会话已绑定到另一 route") from error
            recovered_route = connection.execute(
                "SELECT * FROM routes WHERE route_id=?", (route_id,)
            ).fetchone()
            if recovered_route is None:
                raise LedgerError("ROUTE_NOT_FOUND", f"route 不存在：{route_id}")
            audit_record = {
                "backup_sha256": backup_sha256.strip().casefold(),
                "event_count": fingerprint_count,
                "legacy_identity_sha256": expected_legacy_identity_sha256,
                "precise_identity_sha256": precise_hash,
                "recorded_at": recovered_at,
                "verification_evidence_ref": verification_evidence_ref.strip(),
                "verification_evidence_sha256": verification_evidence_sha256.strip().casefold(),
            }
            try:
                connection.execute(
                    "INSERT INTO schema_meta(key,value) VALUES(?,?)",
                    (f"legacy_route_recovery:{route_id}", canonical_json(audit_record)),
                )
            except sqlite3.IntegrityError as error:
                raise LedgerError(
                    "LEGACY_ROUTE_AUDIT_CONFLICT", "旧 route 恢复审计记录已存在"
                ) from error
        return dict(recovered_route)

    def get_baseline(self, route_id: str) -> int:
        return int(self.get_route(route_id)["baseline_local_id"])

    def update_baseline(self, route_id: str, baseline_local_id: int) -> dict[str, Any]:
        with self._transaction() as connection:
            current = connection.execute(
                "SELECT baseline_local_id FROM routes WHERE route_id=?", (route_id,)
            ).fetchone()
            if current is None:
                raise LedgerError("ROUTE_NOT_FOUND", f"route 不存在：{route_id}")
            if baseline_local_id < current["baseline_local_id"]:
                raise LedgerError("BASELINE_REGRESSION", "baseline 不能回退")
            connection.execute(
                "UPDATE routes SET baseline_local_id=?,updated_at=? WHERE route_id=?",
                (baseline_local_id, utc_now(), route_id),
            )
        return self.get_route(route_id)

    def register_subscription(
        self,
        route_id: str,
        conversation_id: str,
        generation: int,
        *,
        subscription_id: str | None = None,
        state: str = "active",
        listen_capability: bool = True,
        send_capability: bool = False,
        context_read_capability: bool = False,
        policy_ref: str | None = None,
        baseline_event_seq: int | None = None,
        target_host: str = "codex",
        delivery_policy: str = "next_model_boundary",
    ) -> dict[str, Any]:
        validate_delivery_target(target_host, delivery_policy)
        if not conversation_id.strip():
            raise LedgerError("CONVERSATION_REQUIRED", "conversation_id 不能为空")
        if generation < 1:
            raise LedgerError("INVALID_GENERATION", "generation 必须大于等于 1")
        if state not in {"active", "paused", "closed"}:
            raise LedgerError("INVALID_SUBSCRIPTION_STATE", "subscription state 无效")
        if (send_capability or context_read_capability) and not (policy_ref or "").strip():
            raise LedgerError("POLICY_REF_REQUIRED", "启用发送或上下文读取能力必须提供本机 policy_ref")
        subscription_id = subscription_id or str(uuid.uuid4())
        now = utc_now()
        try:
            with self._transaction() as connection:
                route = connection.execute("SELECT state FROM routes WHERE route_id=?", (route_id,)).fetchone()
                if route is None:
                    raise LedgerError("ROUTE_NOT_FOUND", f"route 不存在：{route_id}")
                if state == "active" and route["state"] != "active":
                    raise LedgerError("ROUTE_NOT_ACTIVE", f"route 未处于 active：{route_id}")
                current_event_seq = connection.execute(
                    "SELECT COALESCE(MAX(event_seq),0) FROM events"
                ).fetchone()[0]
                baseline = current_event_seq if baseline_event_seq is None else baseline_event_seq
                if baseline < 0 or baseline > current_event_seq:
                    raise LedgerError("INVALID_SUBSCRIPTION_BASELINE", "subscription baseline 超出事件账本范围")
                connection.execute(
                    """
                        INSERT INTO subscriptions(
                          subscription_id,route_id,conversation_id,generation,state,
                          baseline_event_seq,cursor_event_seq,listen_capability,send_capability,
                          context_read_capability,policy_ref,created_at,updated_at,target_host,delivery_policy
                        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """,
                    (
                        subscription_id,
                        route_id,
                        conversation_id,
                        generation,
                        state,
                        baseline,
                        baseline,
                        int(listen_capability),
                        int(send_capability),
                        int(context_read_capability),
                        policy_ref,
                        now,
                        now,
                        target_host,
                        delivery_policy,
                    ),
                )
        except sqlite3.IntegrityError as error:
            raise LedgerError(
                "SUBSCRIPTION_CONFLICT",
                "subscription_id 或 (route_id,conversation_id,generation) 已存在",
            ) from error
        return self.get_subscription(subscription_id)

    def get_subscription(self, subscription_id: str) -> dict[str, Any]:
        connection = self._connect()
        try:
            row = connection.execute(
                "SELECT * FROM subscriptions WHERE subscription_id=?",
                (subscription_id,),
            ).fetchone()
        finally:
            connection.close()
        if row is None:
            raise LedgerError("SUBSCRIPTION_NOT_FOUND", f"subscription 不存在：{subscription_id}")
        return dict(row)

    def list_subscriptions(
        self,
        *,
        route_id: str = "",
        conversation_id: str = "",
        state: str = "",
        target_host: str = "",
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        parameters: list[Any] = []
        if route_id:
            clauses.append("route_id=?")
            parameters.append(route_id)
        if conversation_id:
            clauses.append("conversation_id=?")
            parameters.append(conversation_id)
        if state:
            clauses.append("state=?")
            parameters.append(state)
        if target_host:
            clauses.append("target_host=?")
            parameters.append(target_host)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        connection = self._connect()
        try:
            rows = connection.execute(
                f"SELECT * FROM subscriptions{where} ORDER BY created_at,subscription_id",
                parameters,
            ).fetchall()
        finally:
            connection.close()
        return [dict(row) for row in rows]

    def _resolve_subscription(
        self,
        connection: sqlite3.Connection,
        identifier: str,
        *,
        route_id: str = "",
        require_subscription: bool = False,
    ) -> sqlite3.Row:
        row = connection.execute(
            "SELECT * FROM subscriptions WHERE subscription_id=?",
            (identifier,),
        ).fetchone()
        if row is not None:
            if route_id and row["route_id"] != route_id:
                raise LedgerError("SUBSCRIPTION_ROUTE_MISMATCH", "subscription 不属于指定 route")
            return row
        if require_subscription:
            raise LedgerError("SUBSCRIPTION_NOT_FOUND", "指定的 subscription_id 不存在")
        compatibility_route = route_id or identifier
        rows = connection.execute(
            "SELECT * FROM subscriptions WHERE route_id=? AND state='active' ORDER BY generation DESC",
            (compatibility_route,),
        ).fetchall()
        if not rows:
            raise LedgerError("SUBSCRIPTION_NOT_FOUND", f"route 没有 active subscription：{compatibility_route}")
        if len(rows) > 1:
            raise LedgerError("AMBIGUOUS_SUBSCRIPTION", "route 已连接多个 active subscription，必须显式指定 subscription_id")
        if rows[0]["target_host"] != "codex":
            raise LedgerError("SUBSCRIPTION_REQUIRED", "非 Codex 的订阅必须显式指定 subscription_id")
        return rows[0]

    def set_subscription_state(
        self,
        subscription_id: str,
        generation: int,
        state: str,
    ) -> dict[str, Any]:
        if state not in {"active", "paused", "closed"}:
            raise LedgerError("INVALID_SUBSCRIPTION_STATE", "subscription state 无效")
        now = utc_now()
        with self._transaction() as connection:
            subscription = connection.execute(
                "SELECT * FROM subscriptions WHERE subscription_id=?",
                (subscription_id,),
            ).fetchone()
            if subscription is None:
                raise LedgerError("SUBSCRIPTION_NOT_FOUND", f"subscription 不存在：{subscription_id}")
            if subscription["generation"] != generation:
                raise LedgerError("STALE_GENERATION", "generation 与 subscription 不一致")
            if subscription["state"] == "closed" and state != "closed":
                raise LedgerError("SUBSCRIPTION_CLOSED", "closed subscription 不能重新启用")
            if state == "closed":
                pending = connection.execute(
                    "SELECT COUNT(*) FROM event_deliveries WHERE subscription_id=? AND state='PENDING'",
                    (subscription_id,),
                ).fetchone()[0]
                if pending:
                    raise LedgerError(
                        "SUBSCRIPTION_HAS_PENDING",
                        "subscription 仍有 pending delivery，必须先精确 ACK 或保持 paused",
                    )
            if state == "active":
                route = connection.execute(
                    "SELECT state FROM routes WHERE route_id=?", (subscription["route_id"],)
                ).fetchone()
                if route is None or route["state"] != "active":
                    raise LedgerError("ROUTE_NOT_ACTIVE", "route 未处于 active")
                current_event_seq = connection.execute(
                    "SELECT COALESCE(MAX(event_seq),0) FROM events"
                ).fetchone()[0]
                connection.execute(
                    "UPDATE subscriptions SET state='active',cursor_event_seq=?,updated_at=? WHERE subscription_id=?",
                    (current_event_seq, now, subscription_id),
                )
                pending = connection.execute(
                    "SELECT COUNT(*) FROM event_deliveries WHERE subscription_id=? AND state='PENDING'",
                    (subscription_id,),
                ).fetchone()[0]
                active_wake = connection.execute(
                    "SELECT 1 FROM subscription_wakes WHERE subscription_id=? AND state IN ('prepared','submitted','unknown')",
                    (subscription_id,),
                ).fetchone()
                if pending and active_wake is None:
                    self._create_logical_wake(connection, subscription_id, generation, now)
            else:
                connection.execute(
                    "UPDATE subscriptions SET state=?,updated_at=? WHERE subscription_id=?",
                    (state, now, subscription_id),
                )
                connection.execute(
                    "UPDATE subscription_wakes SET state='closed' WHERE subscription_id=? AND state IN ('prepared','submitted','unknown')",
                    (subscription_id,),
                )
                connection.execute(
                    "UPDATE subscription_notification_attempts SET state='closed' WHERE subscription_id=? AND state IN ('prepared','unknown')",
                    (subscription_id,),
                )
        return self.get_subscription(subscription_id)

    def set_subscription_capabilities(
        self,
        subscription_id: str,
        generation: int,
        *,
        listen_capability: bool,
        send_capability: bool,
        context_read_capability: bool | None = None,
        policy_ref: str | None = None,
    ) -> dict[str, Any]:
        if (send_capability or context_read_capability) and not (policy_ref or "").strip():
            raise LedgerError("POLICY_REF_REQUIRED", "启用发送或上下文读取能力必须提供本机 policy_ref")
        with self._transaction() as connection:
            changed = connection.execute(
                """
                UPDATE subscriptions
                SET listen_capability=?,send_capability=?,
                    context_read_capability=COALESCE(?,context_read_capability),
                    policy_ref=CASE
                      WHEN ? IS NOT NULL THEN ?
                      WHEN COALESCE(?,context_read_capability)=1 THEN policy_ref
                      ELSE NULL
                    END,
                    updated_at=?
                WHERE subscription_id=? AND generation=? AND state!='closed'
                """,
                (
                    int(listen_capability),
                    int(send_capability),
                    None if context_read_capability is None else int(context_read_capability),
                    policy_ref,
                    policy_ref,
                    None if context_read_capability is None else int(context_read_capability),
                    utc_now(),
                    subscription_id,
                    generation,
                ),
            ).rowcount
            if changed != 1:
                raise LedgerError("SUBSCRIPTION_STATE_CONFLICT", "subscription 不存在、代次不匹配或已关闭")
        return self.get_subscription(subscription_id)

    def ingest_event(
        self,
        route_id: str,
        source_fingerprint: str,
        event_type: str,
        payload: dict[str, Any],
        occurred_at: str | None = None,
        sensitivity: str = "normal",
        deliver_to_subscriptions: bool = True,
    ) -> dict[str, Any]:
        event_id = str(uuid.uuid4())
        observed_at = utc_now()
        persisted_payload = dict(payload)
        persisted_payload.pop("attachment_ref", None)
        attachment_ref = None
        if event_type in {"file", "image", "sticker"}:
            attachment_ref = f"att_{secrets.token_urlsafe(24)}"
            persisted_payload["attachment_ref"] = attachment_ref
        with self._transaction() as connection:
            route = connection.execute("SELECT * FROM routes WHERE route_id=?", (route_id,)).fetchone()
            if route is None or route["state"] != "active":
                raise LedgerError("ROUTE_NOT_ACTIVE", f"route 未处于 active：{route_id}")
            existing = connection.execute(
                "SELECT event_id FROM events WHERE route_id=? AND source_fingerprint=?",
                (route_id, source_fingerprint),
            ).fetchone()
            if existing is not None:
                return {"inserted": False, "event_id": existing["event_id"], "wake": None, "wakes": []}
            event_seq = connection.execute(
                "SELECT COALESCE(MAX(event_seq),0)+1 FROM events"
            ).fetchone()[0]
            connection.execute(
                """
                INSERT INTO events(
                  event_id,route_id,generation,source_fingerprint,occurred_at,observed_at,
                  event_type,payload_json,sensitivity,acked_at,event_seq
                ) VALUES(?,?,?,?,?,?,?,?,?,NULL,?)
                """,
                (
                    event_id,
                    route_id,
                    route["generation"],
                    source_fingerprint,
                    occurred_at,
                    observed_at,
                    event_type,
                    canonical_json(persisted_payload),
                    sensitivity,
                    event_seq,
                ),
            )
            if attachment_ref is not None:
                connection.execute(
                    """
                    INSERT INTO attachments(
                      attachment_ref,event_id,route_id,kind,local_id,server_id,file_name,
                      byte_count,content_md5,mime_hint,width,height,created_at
                    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """,
                    (
                        attachment_ref,
                        event_id,
                        route_id,
                        event_type,
                        persisted_payload.get("local_id"),
                        str(persisted_payload["server_id"])
                        if persisted_payload.get("server_id") is not None
                        else None,
                        persisted_payload.get("attachment_name"),
                        persisted_payload.get("attachment_size"),
                        persisted_payload.get("attachment_md5"),
                        persisted_payload.get("attachment_mime"),
                        persisted_payload.get("attachment_width"),
                        persisted_payload.get("attachment_height"),
                        observed_at,
                    ),
                )
            subscriptions = (
                connection.execute(
                    """
                    SELECT * FROM subscriptions
                    WHERE route_id=? AND state='active' AND listen_capability=1
                    ORDER BY created_at,subscription_id
                    """,
                    (route_id,),
                ).fetchall()
                if deliver_to_subscriptions
                else []
            )
            wakes: list[dict[str, Any]] = []
            for subscription in subscriptions:
                pending_before = connection.execute(
                    "SELECT COUNT(*) FROM event_deliveries WHERE subscription_id=? AND state='PENDING'",
                    (subscription["subscription_id"],),
                ).fetchone()[0]
                connection.execute(
                    "INSERT INTO event_deliveries VALUES(?,?, 'PENDING', ?, NULL)",
                    (subscription["subscription_id"], event_id, observed_at),
                )
                connection.execute(
                    "UPDATE subscriptions SET cursor_event_seq=?,updated_at=? WHERE subscription_id=?",
                    (event_seq, observed_at, subscription["subscription_id"]),
                )
                active_wake = connection.execute(
                    "SELECT * FROM subscription_wakes WHERE subscription_id=? AND state IN ('prepared','submitted','unknown')",
                    (subscription["subscription_id"],),
                ).fetchone()
                if pending_before == 0 and active_wake is None:
                    active_wake = self._create_logical_wake(
                        connection,
                        subscription["subscription_id"],
                        subscription["generation"],
                        observed_at,
                    )
                if active_wake is not None:
                    wakes.append(dict(active_wake))
            return {
                "inserted": True,
                "event_id": event_id,
                "event_seq": event_seq,
                "delivery_count": len(subscriptions),
                "wake": wakes[0] if len(wakes) == 1 else None,
                "wakes": wakes,
            }

    def get_active_wake(
        self, identifier: str, *, route_id: str = "", require_subscription: bool = False
    ) -> dict[str, Any] | None:
        connection = self._connect()
        try:
            subscription = self._resolve_subscription(
                connection, identifier, route_id=route_id, require_subscription=require_subscription
            )
            row = connection.execute(
                "SELECT * FROM subscription_wakes WHERE subscription_id=? AND state IN ('prepared','submitted','unknown')",
                (subscription["subscription_id"],),
            ).fetchone()
        finally:
            connection.close()
        return dict(row) if row else None

    def list_wakes_for_notification(
        self,
        limit: int = 100,
        *,
        cooldown_seconds: float = 60.0,
        now: str | None = None,
        target_host: str = "codex",
    ) -> list[dict[str, Any]]:
        if not 1 <= limit <= 500:
            raise LedgerError("INVALID_LIMIT", "limit 必须在 1 到 500 之间")
        if cooldown_seconds < 0 or cooldown_seconds > 86400:
            raise LedgerError("INVALID_WAKE_COOLDOWN", "wake cooldown 必须在 0 到 86400 秒之间")
        now_value = now or utc_now()
        now_datetime = _parse_datetime(now_value)
        candidates: list[dict[str, Any]] = []
        with self._transaction() as connection:
            wakes = connection.execute(
                """
                SELECT
                  subscription_wakes.*,
                  subscriptions.route_id,
                  subscriptions.conversation_id,
                  subscriptions.policy_ref,
                  subscriptions.target_host,
                  subscriptions.delivery_policy,
                  routes.profile,
                  COUNT(event_deliveries.event_id) AS pending_count,
                  MAX(events.event_seq) AS pending_through_sequence,
                  MAX(event_deliveries.delivered_at) AS pending_through_time
                FROM subscription_wakes
                JOIN subscriptions USING(subscription_id)
                JOIN routes ON routes.route_id=subscriptions.route_id
                JOIN event_deliveries
                  ON event_deliveries.subscription_id=subscription_wakes.subscription_id
                 AND event_deliveries.state='PENDING'
                JOIN events USING(event_id)
                WHERE subscription_wakes.state IN ('prepared','submitted','unknown')
                  AND subscriptions.state='active'
                  AND subscriptions.listen_capability=1
                  AND subscriptions.target_host=?
                  AND routes.state='active'
                GROUP BY subscription_wakes.wake_id
                ORDER BY subscription_wakes.created_at,subscription_wakes.wake_id
                """,
                (target_host,),
            ).fetchall()
            for wake in wakes:
                attempt = connection.execute(
                    """
                    SELECT * FROM subscription_notification_attempts
                    WHERE wake_id=? AND state IN ('prepared','unknown')
                    ORDER BY created_at DESC,notification_id DESC LIMIT 1
                    """,
                    (wake["wake_id"],),
                ).fetchone()
                if attempt is None:
                    latest = connection.execute(
                        """
                        SELECT * FROM subscription_notification_attempts
                        WHERE wake_id=?
                        ORDER BY target_event_seq DESC,created_at DESC LIMIT 1
                        """,
                        (wake["wake_id"],),
                    ).fetchone()
                    if latest is None:
                        notification_id = wake["wake_id"]
                    elif (
                        latest["state"] == "submitted"
                        and latest["target_event_seq"] < wake["pending_through_sequence"]
                        and now_datetime
                        >= _parse_datetime(latest["submitted_at"] or latest["created_at"])
                        + timedelta(seconds=cooldown_seconds)
                    ):
                        notification_id = str(uuid.uuid4())
                    else:
                        continue
                    connection.execute(
                        """
                        INSERT INTO subscription_notification_attempts(
                          notification_id,wake_id,subscription_id,generation,target_event_seq,
                          created_at,submitted_at,state
                        ) VALUES(?,?,?,?,?,?,NULL,'prepared')
                        """,
                        (
                            notification_id,
                            wake["wake_id"],
                            wake["subscription_id"],
                            wake["generation"],
                            wake["pending_through_sequence"],
                            now_value,
                        ),
                    )
                    attempt = connection.execute(
                        "SELECT * FROM subscription_notification_attempts WHERE notification_id=?",
                        (notification_id,),
                    ).fetchone()
                candidate = dict(wake)
                candidate["wake_state"] = candidate["state"]
                candidate.update(
                    {
                        "notification_id": attempt["notification_id"],
                        "state": attempt["state"],
                        "notification_created_at": attempt["created_at"],
                        "notification_submitted_at": attempt["submitted_at"],
                        "target_event_seq": attempt["target_event_seq"],
                    }
                )
                candidates.append(candidate)
                if len(candidates) >= limit:
                    break
        return candidates

    def list_notification_attempts(self, subscription_id: str) -> list[dict[str, Any]]:
        connection = self._connect()
        try:
            rows = connection.execute(
                """
                SELECT * FROM subscription_notification_attempts
                WHERE subscription_id=?
                ORDER BY target_event_seq,created_at,notification_id
                """,
                (subscription_id,),
            ).fetchall()
        finally:
            connection.close()
        return [dict(row) for row in rows]

    def mark_notification_state(
        self,
        notification_id: str,
        expected_states: Sequence[str],
        next_state: str,
    ) -> dict[str, Any]:
        allowed_states = {"prepared", "submitted", "unknown", "closed", "failed"}
        expected = set(expected_states)
        if not expected or not expected.issubset(allowed_states) or next_state not in allowed_states:
            raise LedgerError("INVALID_NOTIFICATION_STATE", "notification state 参数无效")
        with self._transaction() as connection:
            attempt = connection.execute(
                "SELECT * FROM subscription_notification_attempts WHERE notification_id=?",
                (notification_id,),
            ).fetchone()
            if attempt is None:
                raise LedgerError("NOTIFICATION_NOT_FOUND", f"notification 不存在：{notification_id}")
            if attempt["state"] not in expected:
                raise LedgerError("NOTIFICATION_STATE_CONFLICT", "notification state 已变化")
            submitted_at = utc_now() if next_state == "submitted" else attempt["submitted_at"]
            connection.execute(
                "UPDATE subscription_notification_attempts SET state=?,submitted_at=? WHERE notification_id=?",
                (next_state, submitted_at, notification_id),
            )
            wake = connection.execute(
                "SELECT state FROM subscription_wakes WHERE wake_id=?", (attempt["wake_id"],)
            ).fetchone()
            if wake is not None and wake["state"] in {"prepared", "unknown"}:
                if next_state == "submitted":
                    connection.execute(
                        "UPDATE subscription_wakes SET state='submitted' WHERE wake_id=?",
                        (attempt["wake_id"],),
                    )
                elif next_state == "unknown" and wake["state"] == "prepared":
                    connection.execute(
                        "UPDATE subscription_wakes SET state='unknown' WHERE wake_id=?",
                        (attempt["wake_id"],),
                    )
                elif (
                    wake["state"] == "unknown" and attempt["state"] == "unknown"
                    and next_state in {"prepared", "failed"}
                ):
                    sibling = connection.execute(
                        """
                        SELECT state FROM subscription_notification_attempts
                        WHERE wake_id=? AND state IN ('submitted','unknown')
                        ORDER BY CASE state WHEN 'submitted' THEN 0 ELSE 1 END LIMIT 1
                        """,
                        (attempt["wake_id"],),
                    ).fetchone()
                    connection.execute(
                        "UPDATE subscription_wakes SET state=? WHERE wake_id=?",
                        (sibling["state"] if sibling else "prepared", attempt["wake_id"]),
                    )
            updated = connection.execute(
                "SELECT * FROM subscription_notification_attempts WHERE notification_id=?",
                (notification_id,),
            ).fetchone()
        return dict(updated)

    def mark_wake_state(
        self,
        wake_id: str,
        expected_states: Sequence[str],
        next_state: str,
    ) -> dict[str, Any]:
        allowed_states = {"prepared", "submitted", "unknown", "closed", "failed"}
        expected = set(expected_states)
        if not expected or not expected.issubset(allowed_states) or next_state not in allowed_states:
            raise LedgerError("INVALID_WAKE_STATE", "wake state 参数无效")
        with self._transaction() as connection:
            wake = connection.execute(
                "SELECT * FROM subscription_wakes WHERE wake_id=?", (wake_id,)
            ).fetchone()
            if wake is None:
                raise LedgerError("WAKE_NOT_FOUND", f"wake 不存在：{wake_id}")
            if wake["state"] not in expected:
                raise LedgerError("WAKE_STATE_CONFLICT", "wake state 已变化")
            connection.execute(
                "UPDATE subscription_wakes SET state=? WHERE wake_id=?", (next_state, wake_id)
            )
            submitted_at = utc_now() if next_state == "submitted" else None
            connection.execute(
                """
                UPDATE subscription_notification_attempts
                SET state=?,submitted_at=COALESCE(?,submitted_at)
                WHERE wake_id=? AND state IN ('prepared','unknown')
                """,
                (next_state, submitted_at, wake_id),
            )
            updated = connection.execute(
                "SELECT * FROM subscription_wakes WHERE wake_id=?", (wake_id,)
            ).fetchone()
        return dict(updated)

    def list_pending(
        self, identifier: str, limit: int = 100, *, route_id: str = "",
        require_subscription: bool = False, compact: bool = False,
    ) -> list[dict[str, Any]]:
        if not 1 <= limit <= 500:
            raise LedgerError("INVALID_LIMIT", "limit 必须在 1 到 500 之间")
        connection = self._connect()
        try:
            subscription = self._resolve_subscription(
                connection, identifier, route_id=route_id, require_subscription=require_subscription
            )
            rows = connection.execute(
                """
                SELECT events.*,event_deliveries.delivered_at,event_deliveries.state AS delivery_state
                FROM event_deliveries
                JOIN events USING(event_id)
                WHERE event_deliveries.subscription_id=? AND event_deliveries.state='PENDING'
                ORDER BY events.event_seq
                LIMIT ?
                """,
                (subscription["subscription_id"], limit),
            ).fetchall()
        finally:
            connection.close()
        result = [
            {
                **dict(row),
                "subscription_id": subscription["subscription_id"],
                "payload": json.loads(row["payload_json"]),
            }
            for row in rows
        ]
        if compact:
            for event in result:
                del event["payload_json"]
        return result

    def ack(
        self,
        identifier: str,
        generation: int,
        wake_id: str,
        event_ids: Sequence[str],
        *,
        route_id: str = "",
        require_subscription: bool = False,
    ) -> dict[str, Any]:
        unique_ids = list(dict.fromkeys(event_ids))
        if not unique_ids:
            raise LedgerError("EMPTY_ACK", "event_ids 不能为空")
        now = utc_now()
        with self._transaction() as connection:
            subscription = self._resolve_subscription(
                connection, identifier, route_id=route_id, require_subscription=require_subscription
            )
            if subscription["generation"] != generation:
                raise LedgerError("STALE_GENERATION", "generation 与 subscription 不一致")
            wake = connection.execute(
                "SELECT * FROM subscription_wakes WHERE wake_id=? AND subscription_id=?",
                (wake_id, subscription["subscription_id"]),
            ).fetchone()
            if wake is None or wake["state"] not in ACTIVE_WAKE_STATES:
                raise LedgerError("STALE_WAKE", "wake 已失效或不存在")
            if wake["generation"] != generation:
                raise LedgerError("STALE_GENERATION", "generation 与 wake 不一致")
            placeholders = ",".join("?" for _ in unique_ids)
            rows = connection.execute(
                f"""
                SELECT event_deliveries.event_id
                FROM event_deliveries
                JOIN events USING(event_id)
                WHERE event_deliveries.subscription_id=?
                  AND events.route_id=?
                  AND event_deliveries.event_id IN ({placeholders})
                """,
                (subscription["subscription_id"], subscription["route_id"], *unique_ids),
            ).fetchall()
            found = {row["event_id"] for row in rows}
            if found != set(unique_ids):
                raise LedgerError("ACK_EVENT_MISMATCH", "ACK 包含未投递给当前 subscription 的 event_id")
            connection.executemany(
                """
                UPDATE event_deliveries
                SET state='ACKED',acked_at=COALESCE(acked_at,?)
                WHERE subscription_id=? AND event_id=?
                """,
                [(now, subscription["subscription_id"], event_id) for event_id in unique_ids],
            )
            pending = connection.execute(
                "SELECT COUNT(*) FROM event_deliveries WHERE subscription_id=? AND state='PENDING'",
                (subscription["subscription_id"],),
            ).fetchone()[0]
            if pending == 0:
                connection.execute(
                    "UPDATE subscription_wakes SET state='closed' WHERE wake_id=?", (wake_id,)
                )
                connection.execute(
                    "UPDATE subscription_notification_attempts SET state='closed' WHERE wake_id=? AND state IN ('prepared','unknown')",
                    (wake_id,),
                )
        return {
            "subscription_id": subscription["subscription_id"],
            "processed_event_ids": unique_ids,
            "pending_count": pending,
            "wake_active": pending > 0,
        }

    def prepare_draft(
        self,
        route_id: str,
        kind: str,
        payload: dict[str, Any],
        expires_at: str,
        subscription_id: str = "",
    ) -> dict[str, Any]:
        _parse_datetime(expires_at)
        draft_id = str(uuid.uuid4())
        now = utc_now()
        content_hash = payload_sha256(payload)
        with self._transaction() as connection:
            route = connection.execute("SELECT state FROM routes WHERE route_id=?", (route_id,)).fetchone()
            if route is None:
                raise LedgerError("ROUTE_NOT_FOUND", f"route 不存在：{route_id}")
            if route["state"] != "active":
                raise LedgerError("ROUTE_NOT_ACTIVE", f"route 未处于 active：{route_id}")
            if kind.startswith("wechat_"):
                if not subscription_id:
                    raise LedgerError("SUBSCRIPTION_REQUIRED", "微信 outbound 必须显式指定 subscription_id")
                subscription = connection.execute(
                    "SELECT * FROM subscriptions WHERE subscription_id=?",
                    (subscription_id,),
                ).fetchone()
                if subscription is None or subscription["route_id"] != route_id:
                    raise LedgerError("SUBSCRIPTION_ROUTE_MISMATCH", "subscription 不属于目标 route")
                if subscription["state"] != "active" or not subscription["send_capability"]:
                    raise LedgerError("SUBSCRIPTION_SEND_DISABLED", "subscription 未启用发送能力")
                if not (subscription["policy_ref"] or "").strip():
                    raise LedgerError("SUBSCRIPTION_POLICY_MISSING", "subscription 缺少本机发送策略引用")
            connection.execute(
                """
                INSERT INTO outbound_drafts(
                  draft_id,subscription_id,route_id,kind,payload_json,content_sha256,expires_at,state,
                  created_at,updated_at
                ) VALUES(?,?,?,?,?,?,?,'PREPARED',?,?)
                """,
                (
                    draft_id,
                    subscription_id or None,
                    route_id,
                    kind,
                    canonical_json(payload),
                    content_hash,
                    expires_at,
                    now,
                    now,
                ),
            )
        return {"draft_id": draft_id, "content_sha256": content_hash, "state": "PREPARED"}

    def prepare_attachment_upload_draft(
        self,
        subscription_id: str,
        route_id: str,
        kind: str,
        payload: dict[str, Any],
        expires_at: str,
        transfer: dict[str, Any],
        dedupe_key: str,
    ) -> dict[str, Any]:
        if kind not in {"wechat_file", "wechat_image"}:
            raise LedgerError("ATTACHMENT_CAPABILITY_INVALID", "附件草稿类型无效")
        if not dedupe_key.strip():
            raise LedgerError("DEDUPE_KEY_REQUIRED", "dedupe_key 不能为空")
        draft_id = str(uuid.uuid4())
        now = utc_now()
        content_hash = payload_sha256(payload)
        try:
            with self._transaction() as connection:
                route = connection.execute(
                    "SELECT state FROM routes WHERE route_id=?", (route_id,)
                ).fetchone()
                if route is None or route["state"] != "active":
                    raise LedgerError("ROUTE_NOT_ACTIVE", "route 未处于 active")
                subscription = connection.execute(
                    "SELECT route_id,state,send_capability,policy_ref FROM subscriptions WHERE subscription_id=?",
                    (subscription_id,),
                ).fetchone()
                if subscription is None or subscription["route_id"] != route_id:
                    raise LedgerError("SUBSCRIPTION_ROUTE_MISMATCH", "subscription 不属于目标 route")
                if subscription["state"] != "active" or not subscription["send_capability"]:
                    raise LedgerError("SUBSCRIPTION_SEND_DISABLED", "subscription 未启用发送能力")
                if not (subscription["policy_ref"] or "").strip():
                    raise LedgerError("SUBSCRIPTION_POLICY_MISSING", "subscription 缺少本机发送策略引用")
                connection.execute(
                    """
                    INSERT INTO outbound_drafts(
                      draft_id,subscription_id,route_id,kind,payload_json,content_sha256,expires_at,
                      state,created_at,updated_at
                    ) VALUES(?,?,?,?,?,?,?,'PREPARED',?,?)
                    """,
                    (
                        draft_id,
                        subscription_id,
                        route_id,
                        kind,
                        canonical_json(payload),
                        content_hash,
                        expires_at,
                        now,
                        now,
                    ),
                )
                connection.execute(
                    """
                    INSERT INTO attachment_transfers(
                      transfer_id,direction,route_id,file_name,byte_count,sha256,local_path,
                      state,dedupe_key,created_at,updated_at,subscription_id,mime_type,width,height,
                      content_md5,draft_id
                    ) VALUES(?,'upload',?,?,?,?,?,'PREPARED',?,?,?,?,?,?,?,?,?)
                    """,
                    (
                        transfer["transfer_id"],
                        route_id,
                        transfer["file_name"],
                        transfer["byte_count"],
                        transfer["sha256"],
                        transfer["local_path"],
                        dedupe_key,
                        now,
                        now,
                        subscription_id,
                        transfer["mime_type"],
                        transfer["width"],
                        transfer["height"],
                        transfer["content_md5"],
                        draft_id,
                    ),
                )
        except sqlite3.IntegrityError as error:
            raise LedgerError("DEDUPE_KEY_CONFLICT", "dedupe_key 已被使用") from error
        return {"draft_id": draft_id, "content_sha256": content_hash, "state": "PREPARED"}

    def _validate_native_owner_sources(
        self,
        draft: dict[str, Any],
        references: Sequence[dict[str, Any]],
        *,
        bridge: AntigravityBridgeClient | None = None,
        receiver_status: str | None = None,
    ) -> list[dict[str, Any]]:
        subscription = (
            self.get_subscription(draft["subscription_id"]) if draft.get("subscription_id") else None
        )
        validated = []
        for reference in references:
            expected_host = subscription["target_host"] if subscription is not None else None
            declared_host = reference.get("host", expected_host or "codex")
            if declared_host not in ("codex", "antigravity") or (
                expected_host is not None and declared_host != expected_host
            ):
                raise LedgerError("OWNER_SOURCE_MISMATCH", "批准来源与草稿的订阅宿主不一致")
            if declared_host == "codex":
                validated.append(reference)
                continue
            try:
                validated.append(
                    verify_native_owner_reference(
                        bridge or AntigravityBridgeClient(),
                        draft,
                        reference,
                        expected_conversation_id=subscription["conversation_id"] if subscription else None,
                        receiver_status=receiver_status,
                    )
                )
            except OwnerSourceError as error:
                raise LedgerError("OWNER_SOURCE_UNVERIFIED", str(error)) from error
        return validated

    def approve_draft(
        self,
        draft_id: str,
        payload: dict[str, Any],
        owner_authorization_refs: Sequence[dict[str, Any]],
        dedupe_key: str,
        called_at: str | None = None,
        *,
        owner_bridge: AntigravityBridgeClient | None = None,
    ) -> dict[str, Any]:
        if not owner_authorization_refs:
            raise LedgerError("OWNER_AUTH_REQUIRED", "owner_authorization_refs 不能为空")
        if not dedupe_key.strip():
            raise LedgerError("DEDUPE_KEY_REQUIRED", "dedupe_key 不能为空")
        call_time = _parse_owner_instant(called_at or utc_now())
        for reference in owner_authorization_refs:
            required = {"conversation_id", "turn_id", "message_item_id", "role", "authorized_at"}
            if not required.issubset(reference) or reference["role"] != "user":
                raise LedgerError("OWNER_AUTH_INVALID", "授权引用字段不完整或角色不是 user")
            if _parse_owner_instant(reference["authorized_at"], code="OWNER_AUTH_INVALID") >= call_time:
                raise LedgerError("OWNER_AUTH_FUTURE", "授权时间必须早于调用时间")
        candidate = self.get_draft(draft_id)
        if candidate["state"] != "PREPARED":
            raise LedgerError("DRAFT_STATE_INVALID", f"draft 当前状态为 {candidate['state']}")
        if _parse_owner_instant(candidate["expires_at"]) <= call_time:
            raise LedgerError("DRAFT_EXPIRED", "draft 已过期")
        if payload_sha256(payload) != candidate["content_sha256"]:
            raise LedgerError("DRAFT_CHANGED", "正文、目标或附件发生变化，旧批准失效")
        verified_refs = self._validate_native_owner_sources(
            candidate, owner_authorization_refs, bridge=owner_bridge
        )
        now = utc_now()
        try:
            with self._transaction() as connection:
                draft = connection.execute(
                    "SELECT * FROM outbound_drafts WHERE draft_id=?", (draft_id,)
                ).fetchone()
                if draft is None:
                    raise LedgerError("DRAFT_NOT_FOUND", "draft 不存在")
                if draft["state"] != "PREPARED":
                    raise LedgerError("DRAFT_STATE_INVALID", f"draft 当前状态为 {draft['state']}")
                if _parse_owner_instant(draft["expires_at"]) <= call_time:
                    raise LedgerError("DRAFT_EXPIRED", "draft 已过期")
                if payload_sha256(payload) != draft["content_sha256"]:
                    raise LedgerError("DRAFT_CHANGED", "正文、目标或附件发生变化，旧批准失效")
                connection.execute(
                    """
                    UPDATE outbound_drafts
                    SET state='APPROVED',owner_authorization_refs_json=?,dedupe_key=?,updated_at=?
                    WHERE draft_id=?
                    """,
                    (canonical_json(verified_refs), dedupe_key, now, draft_id),
                )
        except sqlite3.IntegrityError as error:
            raise LedgerError("DEDUPE_KEY_CONFLICT", "dedupe_key 已被使用") from error
        return {"draft_id": draft_id, "state": "APPROVED", "dedupe_key": dedupe_key}

    def get_draft(self, draft_id: str) -> dict[str, Any]:
        connection = self._connect()
        try:
            row = connection.execute(
                "SELECT * FROM outbound_drafts WHERE draft_id=?", (draft_id,)
            ).fetchone()
        finally:
            connection.close()
        if row is None:
            raise LedgerError("DRAFT_NOT_FOUND", "draft 不存在")
        result = dict(row)
        result["payload"] = json.loads(result.pop("payload_json"))
        authorization_json = result.pop("owner_authorization_refs_json")
        result["owner_authorization_refs"] = json.loads(authorization_json) if authorization_json else []
        result_json = result.pop("result_json")
        result["result"] = json.loads(result_json) if result_json else None
        return result

    def require_approved_draft(
        self,
        draft_id: str,
        payload: dict[str, Any],
        dedupe_key: str,
        called_at: str | None = None,
    ) -> dict[str, Any]:
        draft = self.get_draft(draft_id)
        if draft["state"] != "APPROVED":
            raise LedgerError("DRAFT_NOT_APPROVED", f"draft 当前状态为 {draft['state']}")
        if draft["dedupe_key"] != dedupe_key:
            raise LedgerError("DEDUPE_KEY_MISMATCH", "dedupe_key 与批准记录不一致")
        if payload_sha256(payload) != draft["content_sha256"]:
            raise LedgerError("DRAFT_CHANGED", "执行参数与批准草稿不一致")
        if not draft["owner_authorization_refs"]:
            raise LedgerError("OWNER_AUTH_REQUIRED", "批准记录缺少 owner_authorization_refs")
        if _parse_owner_instant(draft["expires_at"]) <= _parse_owner_instant(called_at or utc_now()):
            raise LedgerError("DRAFT_EXPIRED", "draft 已过期")
        return draft

    def acquire_draft_execution(
        self,
        draft_id: str,
        payload: dict[str, Any],
        dedupe_key: str,
        execution_id: str,
        lease_expires_at: str,
        *,
        lease_scope: str | None = None,
    ) -> dict[str, Any]:
        now = utc_now()
        call_time = _parse_datetime(now)
        call_instant = _parse_owner_instant(now)
        lease_expiration = _parse_datetime(lease_expires_at)
        if lease_expiration <= call_time:
            raise LedgerError("INVALID_EXECUTION_LEASE", "执行租约必须晚于当前时间")
        try:
            with self._transaction() as connection:
                draft = connection.execute(
                    "SELECT * FROM outbound_drafts WHERE draft_id=?", (draft_id,)
                ).fetchone()
                if draft is None:
                    raise LedgerError("DRAFT_NOT_FOUND", "draft 不存在")
                if draft["state"] != "APPROVED":
                    raise LedgerError("DRAFT_NOT_EXECUTABLE", f"draft 当前状态为 {draft['state']}")
                draft_kind = str(draft["kind"])
                if draft_kind.startswith("wechat_"):
                    effective_lease_scope = lease_scope or "wechat-visible-ui"
                    if effective_lease_scope != "wechat-visible-ui":
                        raise LedgerError(
                            "SEND_LEASE_SCOPE_INVALID",
                            "所有微信 UI 发送必须共享 wechat-visible-ui 租约",
                        )
                else:
                    effective_lease_scope = str(lease_scope or "").strip()
                    if not effective_lease_scope or effective_lease_scope == "wechat-visible-ui":
                        raise LedgerError(
                            "SEND_LEASE_SCOPE_REQUIRED",
                            "非微信执行必须显式使用独立租约 scope",
                        )
                if draft["dedupe_key"] != dedupe_key:
                    raise LedgerError("DEDUPE_KEY_MISMATCH", "dedupe_key 与批准记录不一致")
                if payload_sha256(payload) != draft["content_sha256"]:
                    raise LedgerError("DRAFT_CHANGED", "执行参数与批准草稿不一致")
                if not draft["owner_authorization_refs_json"]:
                    raise LedgerError("OWNER_AUTH_REQUIRED", "批准记录缺少 owner_authorization_refs")
                if _parse_owner_instant(draft["expires_at"]) <= call_instant:
                    raise LedgerError("DRAFT_EXPIRED", "draft 已过期")
                route = connection.execute(
                    "SELECT state FROM routes WHERE route_id=?", (draft["route_id"],)
                ).fetchone()
                if route is None or route["state"] != "active":
                    raise LedgerError("ROUTE_NOT_ACTIVE", "草稿目标 route 已停用或进入隔离")
                if draft_kind.startswith("wechat_"):
                    subscription = connection.execute(
                        "SELECT * FROM subscriptions WHERE subscription_id=?",
                        (draft["subscription_id"],),
                    ).fetchone()
                    if subscription is None or subscription["route_id"] != draft["route_id"]:
                        raise LedgerError(
                            "SUBSCRIPTION_ROUTE_MISMATCH", "草稿 subscription 不再属于目标 route"
                        )
                    if subscription["state"] != "active" or not subscription["send_capability"]:
                        raise LedgerError(
                            "SUBSCRIPTION_SEND_DISABLED", "执行前 subscription 已暂停、关闭或撤销发送能力"
                        )
                    if not (subscription["policy_ref"] or "").strip():
                        raise LedgerError(
                            "SUBSCRIPTION_POLICY_MISSING", "执行前 subscription 缺少本机发送策略引用"
                        )
                    execution_rows = connection.execute(
                        """
                        SELECT draft_id,lease_expires_at FROM outbound_drafts
                        WHERE state='EXECUTING' AND kind LIKE 'wechat_%'
                          AND lease_expires_at IS NOT NULL
                        """
                    ).fetchall()
                    expired_draft_ids = [
                        row["draft_id"]
                        for row in execution_rows
                        if _parse_datetime(row["lease_expires_at"]).astimezone(timezone.utc)
                        <= call_time.astimezone(timezone.utc)
                    ]
                    if expired_draft_ids:
                        placeholders = ",".join("?" for _ in expired_draft_ids)
                        connection.execute(
                            f"""
                            UPDATE outbound_drafts
                            SET state='UNKNOWN',lease_scope=NULL,lease_expires_at=NULL,
                                error_code='EXECUTION_LEASE_EXPIRED',updated_at=?
                            WHERE draft_id IN ({placeholders}) AND state='EXECUTING'
                            """,
                            (call_time.astimezone(timezone.utc).isoformat(), *expired_draft_ids),
                        )
                    active_wechat_execution = connection.execute(
                        """
                        SELECT draft_id FROM outbound_drafts
                        WHERE state='EXECUTING' AND kind LIKE 'wechat_%'
                        LIMIT 1
                        """
                    ).fetchone()
                    if active_wechat_execution is not None:
                        raise LedgerError("SEND_LEASE_BUSY", "已有微信发送正在执行")
                connection.execute(
                    """
                    UPDATE outbound_drafts
                    SET state='EXECUTING',approval_consumed_at=?,execution_id=?,
                        lease_scope=?,lease_expires_at=?,updated_at=?
                    WHERE draft_id=? AND state='APPROVED'
                    """,
                    (
                        utc_now(),
                        execution_id,
                        effective_lease_scope,
                        lease_expires_at,
                        utc_now(),
                        draft_id,
                    ),
                )
        except sqlite3.IntegrityError as error:
            raise LedgerError("SEND_LEASE_BUSY", "已有微信发送正在执行") from error
        return self.get_draft(draft_id)

    def verify_text_draft(
        self,
        draft_id: str,
        observation: dict[str, Any],
    ) -> dict[str, Any]:
        required = {
            "route_id",
            "local_id",
            "server_id",
            "occurred_at",
            "source_kind",
            "source_fingerprint",
            "visible_text",
            "baseline_local_id",
        }
        if not required.issubset(observation):
            raise LedgerError("OUTBOUND_TEXT_PROOF_INVALID", "文字发送证明字段不完整")
        with self._transaction() as connection:
            draft = connection.execute(
                "SELECT * FROM outbound_drafts WHERE draft_id=?", (draft_id,)
            ).fetchone()
            if draft is None:
                raise LedgerError("DRAFT_NOT_FOUND", "draft 不存在")
            if draft["state"] not in {"SEND_ATTEMPTED", "UNKNOWN"}:
                raise LedgerError("DRAFT_STATE_INVALID", f"draft 当前状态为 {draft['state']}")
            if draft["kind"] != "wechat_text":
                raise LedgerError("OUTBOUND_VERIFICATION_UNSUPPORTED", "draft 不是文字发送")
            if observation["route_id"] != draft["route_id"]:
                raise LedgerError("OUTBOUND_OBSERVATION_MISMATCH", "文字证明与草稿 route 不匹配")
            if observation["source_kind"] != "wechat_message_database":
                raise LedgerError("OUTBOUND_TEXT_SOURCE_UNTRUSTED", "文字证明来源不可信")
            result = json.loads(draft["result_json"]) if draft["result_json"] else {}
            environment = result.get("environment_observation")
            if (
                result.get("send_action_invoked") is not True
                or result.get("restore_succeeded") is not True
                or not isinstance(environment, dict)
                or environment.get("restore_skipped_user_interaction") is not False
                or environment.get("foreground_restored") is not True
                or environment.get("mouse_restored") is not True
                or environment.get("clipboard_semantics_restored") is not True
            ):
                raise LedgerError(
                    "OUTBOUND_TEXT_ENVIRONMENT_UNVERIFIED",
                    "文字发送环境没有完整恢复证明",
                )
            payload = json.loads(draft["payload_json"])
            if observation["visible_text"] != payload.get("text"):
                raise LedgerError("OUTBOUND_CONTENT_MISMATCH", "数据库正文与批准草稿不一致")
            local_id = int(observation["local_id"])
            baseline_local_id = int(observation["baseline_local_id"])
            server_id = str(observation["server_id"])
            if local_id <= baseline_local_id or baseline_local_id < 0 or not server_id:
                raise LedgerError("OUTBOUND_TEXT_PROOF_INVALID", "文字消息身份无效")
            audited_baseline = result.get("baseline_local_id")
            if (
                not isinstance(audited_baseline, int)
                or isinstance(audited_baseline, bool)
                or audited_baseline != baseline_local_id
            ):
                raise LedgerError(
                    "OUTBOUND_TEXT_BASELINE_MISMATCH",
                    "文字证明 baseline 与发送审计不一致",
                )

            event = connection.execute(
                "SELECT event_id,payload_json FROM events WHERE route_id=? AND source_fingerprint=?",
                (draft["route_id"], observation["source_fingerprint"]),
            ).fetchone()
            if event is None:
                route = connection.execute(
                    "SELECT generation FROM routes WHERE route_id=?", (draft["route_id"],)
                ).fetchone()
                event_id = str(uuid.uuid4())
                observed_at = utc_now()
                event_seq = connection.execute(
                    "SELECT COALESCE(MAX(event_seq),0)+1 FROM events"
                ).fetchone()[0]
                event_payload = {
                    "kind": "text",
                    "direction": "outbound",
                    "visible_text": observation["visible_text"],
                    "local_id": local_id,
                    "server_id": server_id,
                }
                connection.execute(
                    """
                    INSERT INTO events(
                      event_id,route_id,generation,source_fingerprint,occurred_at,observed_at,
                      event_type,payload_json,sensitivity,acked_at,event_seq
                    ) VALUES(?,?,?,?,?,?, 'text',?,'normal',?,?)
                    """,
                    (
                        event_id,
                        draft["route_id"],
                        route["generation"],
                        observation["source_fingerprint"],
                        observation["occurred_at"],
                        observed_at,
                        canonical_json(event_payload),
                        observed_at,
                        event_seq,
                    ),
                )
            else:
                event_id = event["event_id"]
                event_payload = json.loads(event["payload_json"])
                if (
                    event_payload.get("direction") != "outbound"
                    or event_payload.get("visible_text") != observation["visible_text"]
                ):
                    raise LedgerError(
                        "OUTBOUND_OBSERVATION_MISMATCH",
                        "已有事件不能证明当前文字草稿",
                    )
            try:
                connection.execute(
                    "INSERT INTO outbound_verifications(observed_event_id,draft_id,verified_at) VALUES(?,?,?)",
                    (event_id, draft_id, utc_now()),
                )
            except sqlite3.IntegrityError as error:
                raise LedgerError(
                    "OUTBOUND_OBSERVATION_ALREADY_USED",
                    "同一数据库文字记录不能验证多个草稿",
                ) from error
            result["text_observation"] = {
                "event_id": event_id,
                "local_id": local_id,
                "server_id": server_id,
                "occurred_at": observation["occurred_at"],
                "source_kind": observation["source_kind"],
            }
            connection.execute(
                """
                UPDATE outbound_drafts
                SET state='VERIFIED',result_json=?,error_code=NULL,updated_at=?
                WHERE draft_id=?
                """,
                (canonical_json(result), utc_now(), draft_id),
            )
        return self.get_draft(draft_id)

    def finish_draft_execution(
        self,
        draft_id: str,
        execution_id: str,
        next_state: str,
        result: dict[str, Any] | None = None,
        error_code: str | None = None,
    ) -> dict[str, Any]:
        if next_state not in {"SEND_ATTEMPTED", "FAILED", "UNKNOWN"}:
            raise LedgerError("DRAFT_STATE_INVALID", "执行完成状态无效")
        with self._transaction() as connection:
            changed = connection.execute(
                """
                UPDATE outbound_drafts
                SET state=?,result_json=?,error_code=?,lease_scope=NULL,lease_expires_at=NULL,updated_at=?
                WHERE draft_id=? AND execution_id=? AND state='EXECUTING'
                """,
                (
                    next_state,
                    canonical_json(result) if result is not None else None,
                    error_code,
                    utc_now(),
                    draft_id,
                    execution_id,
                ),
            ).rowcount
            if changed != 1:
                raise LedgerError("DRAFT_STATE_CONFLICT", "draft 执行租约不存在或已结束")
        return self.get_draft(draft_id)

    def count_active_wechat_executions(self) -> int:
        connection = self._connect()
        try:
            row = connection.execute(
                """
                SELECT COUNT(*) FROM outbound_drafts
                WHERE state='EXECUTING' AND kind LIKE 'wechat_%'
                """
            ).fetchone()
        finally:
            connection.close()
        return int(row[0])

    def recover_expired_executions(self, called_at: str | None = None) -> list[str]:
        now = _parse_datetime(called_at or utc_now()).astimezone(timezone.utc)
        now_iso = now.isoformat()
        with self._transaction() as connection:
            rows = connection.execute(
                """
                SELECT draft_id,lease_expires_at FROM outbound_drafts
                WHERE state='EXECUTING' AND lease_expires_at IS NOT NULL
                """
            ).fetchall()
            draft_ids = [
                row["draft_id"]
                for row in rows
                if _parse_datetime(row["lease_expires_at"]).astimezone(timezone.utc) <= now
            ]
            if draft_ids:
                placeholders = ",".join("?" for _ in draft_ids)
                connection.execute(
                    f"""
                    UPDATE outbound_drafts
                    SET state='UNKNOWN',lease_scope=NULL,lease_expires_at=NULL,
                        error_code='EXECUTION_LEASE_EXPIRED',updated_at=?
                    WHERE draft_id IN ({placeholders}) AND state='EXECUTING'
                    """,
                    (now_iso, *draft_ids),
                )
        return draft_ids

    def verify_draft(self, draft_id: str, observed_event_id: str) -> dict[str, Any]:
        draft = self.get_draft(draft_id)
        if str(draft["kind"]).startswith("wechat_"):
            raise LedgerError(
                "OUTBOUND_LEGACY_OBSERVATION_DISABLED",
                "微信发送只能使用带 baseline、数据库身份和环境恢复证明的专用验证器",
            )
        raise LedgerError(
            "OUTBOUND_VERIFICATION_UNSUPPORTED",
            f"draft 类型 {draft['kind']} 不支持事件观察验证",
        )

    def verify_attachment_draft(
        self,
        draft_id: str,
        observation: dict[str, Any],
        *,
        owner_bridge: AntigravityBridgeClient | None = None,
    ) -> dict[str, Any]:
        required = {
            "route_id",
            "local_id",
            "server_id",
            "observed_at",
            "source_kind",
            "baseline_local_id",
            "remote_confirmation",
        }
        if not required.issubset(observation):
            raise LedgerError("OUTBOUND_ATTACHMENT_PROOF_INVALID", "附件发送证明字段不完整")
        confirmation = observation["remote_confirmation"]
        if isinstance(confirmation, dict):
            reference = confirmation.get("owner_confirmation_ref")
            status = confirmation.get("status")
            if isinstance(reference, dict) and status in (
                "receiver_visible_and_downloadable", "receiver_downloaded",
            ):
                attachment_candidate = self.get_draft(draft_id)
                if attachment_candidate["state"] in {"SEND_ATTEMPTED", "UNKNOWN"}:
                    verified_ref, = self._validate_native_owner_sources(
                        attachment_candidate, [reference], bridge=owner_bridge, receiver_status=status,
                    )
                    observation = {
                        **observation,
                        "remote_confirmation": {**confirmation, "owner_confirmation_ref": verified_ref},
                    }
        with self._transaction() as connection:
            draft = connection.execute(
                "SELECT * FROM outbound_drafts WHERE draft_id=?", (draft_id,)
            ).fetchone()
            if draft is None:
                raise LedgerError("DRAFT_NOT_FOUND", "draft 不存在")
            if draft["state"] not in {"SEND_ATTEMPTED", "UNKNOWN"}:
                raise LedgerError("DRAFT_STATE_INVALID", f"draft 当前状态为 {draft['state']}")
            if draft["kind"] not in {"wechat_file", "wechat_image"}:
                raise LedgerError("OUTBOUND_VERIFICATION_UNSUPPORTED", "draft 不是附件发送")
            if observation["route_id"] != draft["route_id"]:
                raise LedgerError("OUTBOUND_OBSERVATION_MISMATCH", "附件证明与草稿 route 不匹配")
            if observation["source_kind"] != "wechat_message_database":
                raise LedgerError("OUTBOUND_ATTACHMENT_SOURCE_UNTRUSTED", "附件证明来源不可信")
            result = json.loads(draft["result_json"]) if draft["result_json"] else {}
            environment = result.get("environment_observation")
            if (
                result.get("restore_succeeded") is not True
                or not isinstance(environment, dict)
                or environment.get("restore_skipped_user_interaction") is not False
                or environment.get("foreground_restored") is not True
                or environment.get("mouse_restored") is not True
                or environment.get("clipboard_semantics_restored") is not True
            ):
                raise LedgerError(
                    "OUTBOUND_ATTACHMENT_ENVIRONMENT_UNVERIFIED",
                    "附件执行环境没有完整恢复证明",
                )
            remote_confirmation = observation["remote_confirmation"]
            if not isinstance(remote_confirmation, dict):
                raise LedgerError("OUTBOUND_ATTACHMENT_REMOTE_PROOF_INVALID", "接收端确认格式无效")
            if remote_confirmation.get("status") not in {
                "receiver_visible_and_downloadable",
                "receiver_downloaded",
            }:
                raise LedgerError("OUTBOUND_ATTACHMENT_REMOTE_PROOF_INVALID", "接收端确认状态无效")
            payload = json.loads(draft["payload_json"])
            remote_identity = {
                "draft_id": draft_id,
                "route_id": draft["route_id"],
                "file_name": payload.get("file_name"),
                "byte_count": payload.get("byte_count"),
                "sha256": payload.get("sha256"),
                "content_md5": payload.get("content_md5"),
            }
            if any(remote_confirmation.get(key) != value for key, value in remote_identity.items()):
                raise LedgerError(
                    "OUTBOUND_ATTACHMENT_REMOTE_PROOF_INVALID",
                    "接收端确认与附件草稿身份不一致",
                )
            confirmation_ref = remote_confirmation.get("owner_confirmation_ref")
            confirmation_required = {
                "conversation_id",
                "turn_id",
                "message_item_id",
                "role",
                "authorized_at",
            }
            if (
                not isinstance(confirmation_ref, dict)
                or not confirmation_required.issubset(confirmation_ref)
                or confirmation_ref.get("role") != "user"
                or any(
                    not isinstance(confirmation_ref.get(key), str)
                    or not confirmation_ref.get(key)
                    for key in confirmation_required
                )
            ):
                raise LedgerError("OUTBOUND_ATTACHMENT_REMOTE_PROOF_INVALID", "接收端确认缺少主人消息引用")
            proof_error = "OUTBOUND_ATTACHMENT_REMOTE_PROOF_INVALID"
            confirmation_time = _parse_owner_instant(confirmation_ref["authorized_at"], code=proof_error)
            if confirmation_time < _parse_owner_instant(observation["observed_at"], code=proof_error):
                raise LedgerError("OUTBOUND_ATTACHMENT_REMOTE_PROOF_INVALID", "接收端确认早于发送端数据库记录")
            if confirmation_time >= _parse_owner_instant(utc_now(), code=proof_error):
                raise LedgerError("OUTBOUND_ATTACHMENT_REMOTE_PROOF_INVALID", "接收端确认时间不得晚于当前调用")
            local_id = int(observation["local_id"])
            baseline_local_id = int(observation["baseline_local_id"])
            server_id = str(observation["server_id"])
            if local_id <= baseline_local_id or baseline_local_id < 0 or not server_id:
                raise LedgerError("OUTBOUND_ATTACHMENT_PROOF_INVALID", "附件消息身份无效")
            try:
                connection.execute(
                    """
                    INSERT INTO outbound_attachment_verifications(
                      draft_id,route_id,local_id,server_id,verified_at
                    ) VALUES(?,?,?,?,?)
                    """,
                    (draft_id, draft["route_id"], local_id, server_id, utc_now()),
                )
            except sqlite3.IntegrityError as error:
                raise LedgerError(
                    "OUTBOUND_OBSERVATION_ALREADY_USED",
                    "同一数据库附件记录不能验证多个草稿",
                ) from error
            result["attachment_observation"] = {
                "local_id": local_id,
                "server_id": server_id,
                "observed_at": observation["observed_at"],
                "source_kind": observation["source_kind"],
            }
            result["remote_confirmation"] = remote_confirmation
            connection.execute(
                """
                UPDATE outbound_drafts
                SET state='VERIFIED',result_json=?,error_code=NULL,updated_at=?
                WHERE draft_id=?
                """,
                (canonical_json(result), utc_now(), draft_id),
            )
            transfer_id = payload.get("transfer_id")
            if isinstance(transfer_id, str) and transfer_id:
                connection.execute(
                    """
                    UPDATE attachment_transfers
                    SET state='VERIFIED',result_json=?,updated_at=?
                    WHERE transfer_id=? AND draft_id=? AND direction='upload'
                    """,
                    (canonical_json(result["attachment_observation"]), utc_now(), transfer_id, draft_id),
                )
        return self.get_draft(draft_id)

    def mark_draft_unknown(
        self,
        draft_id: str,
        expected_states: Sequence[str],
        error_code: str,
        result: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        allowed = {"SEND_ATTEMPTED", "UNKNOWN"}
        expected = tuple(dict.fromkeys(expected_states))
        if not expected or not set(expected).issubset(allowed):
            raise LedgerError("DRAFT_STATE_INVALID", "UNKNOWN 转换来源状态无效")
        placeholders = ",".join("?" for _ in expected)
        with self._transaction() as connection:
            changed = connection.execute(
                f"""
                UPDATE outbound_drafts
                SET state='UNKNOWN',error_code=?,result_json=COALESCE(?,result_json),updated_at=?
                WHERE draft_id=? AND state IN ({placeholders})
                """,
                (
                    error_code,
                    canonical_json(result) if result is not None else None,
                    utc_now(),
                    draft_id,
                    *expected,
                ),
            ).rowcount
            if changed != 1:
                raise LedgerError("DRAFT_STATE_CONFLICT", "draft 不处于可标记 UNKNOWN 的状态")
        return self.get_draft(draft_id)

    def mark_draft_state(self, draft_id: str, expected: str, next_state: str) -> dict[str, Any]:
        if expected not in OUTBOUND_STATES or next_state not in OUTBOUND_STATES:
            raise LedgerError("DRAFT_STATE_INVALID", "draft 状态不在允许集合中")
        with self._transaction() as connection:
            changed = connection.execute(
                "UPDATE outbound_drafts SET state=?,updated_at=? WHERE draft_id=? AND state=?",
                (next_state, utc_now(), draft_id, expected),
            ).rowcount
            if changed != 1:
                raise LedgerError("DRAFT_STATE_CONFLICT", f"draft 不是预期状态 {expected}")
        return self.get_draft(draft_id)
