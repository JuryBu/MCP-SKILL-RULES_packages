"""WeChat database observer — read-only message discovery via decrypted SQLite.

This module reads the locally stored WeChat (WCDB/SQLCipher4) databases after
they have been decrypted by the key extraction tool.  It provides:

* ``DbObserver`` — polls decrypted message databases for new rows since a
  baseline, maps them to authorised routes, and yields ``Observation`` dicts
  ready for ingestion into the ``EventLedger``.

The observer is intentionally stateless across restarts: the baseline
(high-water mark per route) is persisted in the ledger's ``routes`` table
via the ``identity`` JSON column, so a fresh process picks up exactly where
the previous one left off without replaying old history.

Security boundaries:
* No injection, Hook, DLL load, or process memory access.
* No network calls.
* No writes to the WeChat data directory.
* Only reads from the private decrypted copy maintained by the key tool.
"""

from __future__ import annotations

import hashlib
import mimetypes
import os
import re
import sqlite3
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Sequence

from .forwarded_record import MAX_RECORD_XML_CHARACTERS

MAX_CONTEXT_FORWARD_SOURCE_CHARACTERS = 1_000_000

try:
    import zstandard as zstd
    _ZDCTX = zstd.ZstdDecompressor()
except ImportError:
    _ZDCTX = None

PAGE_SZ = 4096
SALT_SZ = 16
RESERVE_SZ = 80
IV_SZ = 16
HMAC_SZ = 64
SQLITE_HDR = b"SQLite format 3\x00"


@dataclass(frozen=True)
class RouteBinding:
    """One precise authorised chat resource mapped to a route_id."""
    route_id: str
    exact_title: str
    chat_type: str  # "friend" or "group"
    username: str   # wxid_xxx or xxx@chatroom
    owner_account_key: str = ""
    owner_sender_username: str = ""


def resolve_owner_sender_username(
    route: dict[str, Any],
    *,
    default_owner_account_key: str,
    default_owner_sender_username: str,
) -> str:
    route_sender = str(route.get("ownerSenderUsername") or "").strip()
    if route_sender:
        return route_sender
    route_owner_account_key = str(
        route.get("ownerAccountKey") or default_owner_account_key
    ).strip()
    normalized_default_key = default_owner_account_key.strip()
    if route_owner_account_key and route_owner_account_key == normalized_default_key:
        return default_owner_sender_username.strip()
    return ""


@dataclass(frozen=True)
class Observation:
    """One observed message ready for ledger ingestion."""
    route_id: str
    source_fingerprint: str
    event_type: str
    payload: dict[str, Any]
    occurred_at: str
    sensitivity: str = "normal"
    forwarded_source_sha256: str | None = None
    forwarded_markup: str | None = field(default=None, repr=False)
    forwarded_limit_state: str | None = None


class DbObserver:
    """Read-only observer for decrypted WeChat message databases.

    Parameters
    ----------
    decrypted_dir
        Path to the directory containing decrypted .db files (same layout
        as the original ``db_storage`` tree).
    bindings
        Authorised route bindings — only messages from these chats are
        observed.
    """

    def __init__(self, decrypted_dir: str | Path, bindings: Sequence[RouteBinding]) -> None:
        self.decrypted_dir = Path(decrypted_dir)
        self._bindings = {b.username: b for b in bindings}
        self._sender_cache: dict[int, str] = {}
        self._contact_cache: dict[str, str] = {}
        self._load_sender_cache()

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _msg_db_path(self) -> Path:
        return self.decrypted_dir / "message" / "message_0.db"

    def _contact_db_path(self) -> Path:
        return self.decrypted_dir / "contact" / "contact.db"

    def _session_db_path(self) -> Path:
        return self.decrypted_dir / "session" / "session.db"

    @staticmethod
    def _open_read_only(path: Path) -> sqlite3.Connection:
        """Open an existing SQLite database without permitting writes."""
        return sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)

    def _load_sender_cache(self) -> None:
        """Populate sender_id -> display_name cache from Name2Id."""
        path = self._msg_db_path()
        if not path.exists():
            return
        sender_cache: dict[int, str] = {}
        conn = self._open_read_only(path)
        try:
            rows = conn.execute("SELECT rowid, user_name FROM Name2Id").fetchall()
            for rowid, user_name in rows:
                sender_cache[rowid] = user_name or "<system>"
        except sqlite3.OperationalError:
            return
        finally:
            conn.close()
        self._sender_cache = sender_cache

    def _sender_name(self, sender_id: int) -> str:
        return self._sender_cache.get(sender_id, f"id={sender_id}")

    @staticmethod
    def _message_direction(
        sender_username: str,
        owner_sender_username: str,
        status: int | None,
        origin_source: int | None,
    ) -> tuple[str, str]:
        sender = sender_username.strip()
        owner_sender = owner_sender_username.strip()
        if owner_sender and sender == owner_sender:
            return "outbound", "verified_owner_sender"
        if owner_sender and (not sender or sender.startswith("id=")):
            return "unknown", "owner_sender_unresolved"
        if status == 2 and origin_source == 1:
            return "outbound", "database_outbound"
        if status in {3, 4} or origin_source == 2:
            return "inbound", "database_inbound"
        return "unknown", "untrusted_database_direction"

    @staticmethod
    def _strip_group_sender_prefix(content: str, sender_username: str) -> str:
        prefix = f"{sender_username}:\n"
        return content[len(prefix):] if sender_username and content.startswith(prefix) else content

    def _contact_display_name(self, username: str) -> str:
        """Look up nick_name from contact.db for a username."""
        if username in self._contact_cache:
            return self._contact_cache[username]
        path = self._contact_db_path()
        if not path.exists():
            return username
        conn = self._open_read_only(path)
        try:
            row = conn.execute(
                "SELECT nick_name FROM contact WHERE username = ?", (username,)
            ).fetchone()
            name = row[0] if row else username
        finally:
            conn.close()
        self._contact_cache[username] = name
        return name

    @staticmethod
    def _msg_table_name(username: str) -> str:
        """WCDB names per-conversation tables as Msg_<MD5(username)>."""
        return "Msg_" + hashlib.md5(username.encode("utf-8")).hexdigest()

    @staticmethod
    def _decompress_field(data: bytes | str | None, ct: int) -> str:
        """Decompress a WCDB field.  ct == 0 means raw, ct == 4 means zstd."""
        if data is None:
            return ""
        if isinstance(data, str):
            return data
        if ct == 0:
            return data.decode("utf-8", errors="replace")
        if ct == 4 and _ZDCTX is not None:
            try:
                return _ZDCTX.decompress(data).decode("utf-8", errors="replace")
            except Exception:
                try:
                    return _ZDCTX.decompress(data, max_output_size=len(data) * 30).decode(
                        "utf-8", errors="replace"
                    )
                except Exception:
                    return ""
        return data.decode("utf-8", errors="replace")

    @staticmethod
    def _classify_message(local_type: int, content: str) -> str:
        """Classify a message by its WeChat local_type and content XML.

        WeChat encodes message type in ``local_type``.  For ordinary messages
        the low byte is the primary type (1=text, 3=image, ...).  System and
        revoke messages use large values (10000, 10002) that do not fit in a
        single byte, so we check the full value first.
        """
        if local_type == 10000:
            return "system"
        if local_type == 10002:
            return "revoke"
        base_type = local_type & 0xFF
        if base_type == 1:
            return "text"
        if base_type == 3:
            return "image"
        if base_type == 34:
            return "voice"
        if base_type == 43:
            return "video"
        if base_type == 47:
            return "sticker"
        if base_type == 48:
            return "location"
        if base_type == 49:
            # App message — sub-classify by <type> in XML
            try:
                root = ET.fromstring(content)
                app_type = root.find(".//appmsg/type")
                if app_type is not None:
                    sub = int(app_type.text or 0)
                    if sub == 6:
                        return "file"
                    if sub == 5:
                        return "link"
                    if sub == 33 or sub == 36:
                        return "mini_program"
                    if sub == 51:
                        return "unknown_app"
            except ET.ParseError:
                pass
            return "app"
        return "unknown"

    @staticmethod
    def _extract_text(content: str, msg_type: str) -> str:
        """Extract visible text from message content."""
        if msg_type == "text":
            return content.strip()
        if msg_type == "system":
            return content.strip()
        if msg_type in ("image", "voice", "video", "sticker"):
            return ""
        if msg_type == "location":
            try:
                root = ET.fromstring(content)
                loc = root.find(".//location")
                if loc is not None:
                    label = loc.get("label", "")
                    poiname = loc.get("poiname", "")
                    return f"[位置] {poiname} {label}".strip()
            except ET.ParseError:
                pass
            return "[位置]"
        if msg_type in ("file", "link", "mini_program", "app", "unknown_app"):
            try:
                root = ET.fromstring(content)
                title_el = root.find(".//appmsg/title")
                if title_el is not None and title_el.text:
                    title = title_el.text.strip()
                    if msg_type == "file":
                        return f"[文件] {title}"
                    if msg_type == "link":
                        return f"[链接] {title}"
                    return f"[小程序] {title}" if msg_type == "mini_program" else title
            except ET.ParseError:
                pass
            return f"[{msg_type}]"
        return content[:200] if content else ""

    @staticmethod
    def _extract_attachment_info(content: str, msg_type: str) -> dict[str, Any]:
        """Extract non-secret attachment metadata without materializing bytes."""
        if msg_type not in ("file", "image", "sticker", "link", "mini_program", "app", "unknown_app"):
            return {}

        def positive_int(value: str | None) -> int | None:
            try:
                parsed = int(value or 0)
            except (TypeError, ValueError):
                return None
            return parsed if parsed > 0 else None

        try:
            root = ET.fromstring(content)
            if msg_type == "sticker":
                emoji = root.find(".//emoji")
                if emoji is None:
                    return {}
                content_md5 = (emoji.get("md5") or "").strip().lower()
                info: dict[str, Any] = {}
                if re.fullmatch(r"[0-9a-f]{32}", content_md5):
                    info["attachment_md5"] = content_md5
                    info["attachment_name"] = f"sticker-{content_md5}"
                for source, target in (
                    ("len", "attachment_size"),
                    ("width", "attachment_width"),
                    ("height", "attachment_height"),
                ):
                    parsed = positive_int(emoji.get(source))
                    if parsed is not None:
                        info[target] = parsed
                info["attachment_mime"] = "image/*"
                return info

            if msg_type == "image":
                image = root.find(".//img")
                if image is None:
                    return {}
                info = {}
                content_md5 = (
                    image.get("originsourcemd5")
                    or image.get("md5")
                    or image.get("origmd5")
                    or ""
                ).strip().lower()
                if re.fullmatch(r"[0-9a-f]{32}", content_md5):
                    info["attachment_md5"] = content_md5
                    info["attachment_name"] = f"image-{content_md5}"
                for source in ("hdlength", "length", "hevc_mid_size", "midlength", "thumblength"):
                    parsed = positive_int(image.get(source))
                    if parsed is not None:
                        info["attachment_size"] = parsed
                        break
                for source, target in (
                    ("cdnhdwidth", "attachment_width"),
                    ("cdnhdheight", "attachment_height"),
                    ("width", "attachment_width"),
                    ("height", "attachment_height"),
                ):
                    parsed = positive_int(image.get(source))
                    if parsed is not None and target not in info:
                        info[target] = parsed
                info["attachment_mime"] = "image/*"
                return info

            appmsg = root.find(".//appmsg")
            if appmsg is None:
                return {}
            info: dict[str, Any] = {}
            title_el = appmsg.find("title")
            if title_el is not None and title_el.text:
                info["attachment_name"] = title_el.text.strip()
            attach = appmsg.find("appattach")
            if attach is not None:
                total = attach.find("totallen")
                if total is not None and total.text:
                    size = int(total.text)
                    if size > 0:
                        info["attachment_size"] = size
                        if size >= 1024 * 1024:
                            info["attachment_size_display"] = f"{size / 1024 / 1024:.1f}MB"
                        else:
                            info["attachment_size_display"] = f"{size / 1024:.0f}KB"
                fileext = (attach.findtext("fileext") or "").strip().lower()
                if fileext:
                    info["attachment_mime"] = mimetypes.guess_type(f"file.{fileext}")[0] or "application/octet-stream"
            content_md5 = (appmsg.findtext("md5") or "").strip().lower()
            if re.fullmatch(r"[0-9a-f]{32}", content_md5):
                info["attachment_md5"] = content_md5
            return info
        except (ET.ParseError, ValueError):
            return {}

    @staticmethod
    def _message_columns(conn: sqlite3.Connection, table_name: str) -> set[str]:
        return {
            column[1]
            for column in conn.execute(f"PRAGMA table_info([{table_name}])").fetchall()
        }

    def _read_message_rows(
        self,
        conn: sqlite3.Connection,
        binding: RouteBinding,
        minimum_local_id: int,
        maximum_local_id: int | None,
        *,
        descending: bool = False,
        limit: int | None = None,
        chronological: bool = False,
        start_time_key: tuple[int, int] | None = None,
        end_time_key: tuple[int, int] | None = None,
        include_time_bounds: bool = False,
    ) -> list[sqlite3.Row]:
        if limit is not None and limit <= 0:
            return []
        table_name = self._msg_table_name(binding.username)
        columns = self._message_columns(conn, table_name)
        if not columns:
            return []
        origin_source = (
            "origin_source" if "origin_source" in columns else "NULL AS origin_source"
        )
        where = "local_id >= ?"
        parameters: list[int] = [minimum_local_id]
        if maximum_local_id is not None:
            where += " AND local_id <= ?"
            parameters.append(maximum_local_id)
        if start_time_key is not None:
            where += " AND (create_time, local_id) >= (?, ?)" if include_time_bounds else " AND (create_time, local_id) > (?, ?)"
            parameters.extend(start_time_key)
        if end_time_key is not None:
            where += " AND (create_time, local_id) <= (?, ?)" if include_time_bounds else " AND (create_time, local_id) < (?, ?)"
            parameters.extend(end_time_key)
        limit_clause = ""
        if limit is not None:
            limit_clause = " LIMIT ?"
            parameters.append(limit)
        order = "DESC" if descending else "ASC"
        order_clause = f"create_time {order}, local_id {order}" if chronological else f"local_id {order}"
        try:
            return conn.execute(
                f"""
                SELECT local_id, server_id, local_type, sort_seq,
                       real_sender_id, create_time, status,
                       {origin_source},
                       source, message_content,
                       WCDB_CT_message_content, WCDB_CT_source
                FROM [{table_name}]
                WHERE {where}
                ORDER BY {order_clause}{limit_clause}
                """,
                parameters,
            ).fetchall()
        except sqlite3.OperationalError:
            return []

    def _message_content(
        self, binding: RouteBinding, message: sqlite3.Row | dict[str, Any], sender_username: str,
    ) -> str:
        content = self._decompress_field(
            message["message_content"], message["WCDB_CT_message_content"]
        )
        if binding.chat_type == "group":
            content = self._strip_group_sender_prefix(content, sender_username)
        return content

    def _observation_from_row(
        self, binding: RouteBinding, row: sqlite3.Row, *, forwarded_budget: int | None = None,
    ) -> Observation:
        message = dict(row)
        sender_username = self._sender_name(message["real_sender_id"])
        content = self._message_content(binding, message, sender_username)
        msg_type = self._classify_message(message["local_type"], content)
        visible_text = self._extract_text(content, msg_type)
        attachment_info = self._extract_attachment_info(content, msg_type)
        sender_display = self._contact_display_name(sender_username)
        direction, direction_basis = self._message_direction(
            sender_username,
            binding.owner_sender_username,
            message["status"],
            message["origin_source"],
        )

        source_fingerprint = (
            f"{binding.username}:{message['local_id']}:{message['server_id']}"
        )
        occurred_at = datetime.fromtimestamp(
            message["create_time"], tz=timezone.utc
        ).isoformat()
        sensitivity = (
            "awaiting_owner_instruction"
            if msg_type in ("image", "file", "sticker")
            else "normal"
        )
        payload: dict[str, Any] = {
            "kind": msg_type,
            "direction": direction,
            "direction_basis": direction_basis,
            "database_status": message["status"],
            "database_origin_source": message["origin_source"],
            "sender_display": sender_display,
            "sender_username": sender_username,
            "message_time_display": occurred_at,
            "visible_text": visible_text,
            "local_id": message["local_id"],
            "server_id": message["server_id"],
            "source_window_identity": binding.exact_title,
        }
        payload.update(attachment_info)
        forwarded_sha256 = None
        forwarded_markup = None
        forwarded_limit_state = None
        if forwarded_budget is not None and msg_type == "app" and "<recorditem" in content:
            forwarded_sha256 = hashlib.sha256(content.encode("utf-8")).hexdigest()
            if len(content) > MAX_RECORD_XML_CHARACTERS:
                forwarded_limit_state = "source_too_large"
            elif len(content) > forwarded_budget:
                forwarded_limit_state = "source_budget_exhausted"
            else:
                forwarded_markup = content
        return Observation(
            route_id=binding.route_id,
            source_fingerprint=source_fingerprint,
            event_type=msg_type,
            payload=payload,
            occurred_at=occurred_at,
            sensitivity=sensitivity,
            forwarded_source_sha256=forwarded_sha256,
            forwarded_markup=forwarded_markup,
            forwarded_limit_state=forwarded_limit_state,
        )

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def establish_baseline(self) -> dict[str, int]:
        """Return the high-water mark (max local_id) per route.

        Call this once when activating a route to prevent old-history replay.
        The returned dict maps ``route_id`` to ``max_local_id``; persist it
        in the route's identity JSON and pass it to ``poll_new_messages``.
        """
        baselines: dict[str, int] = {}
        path = self._msg_db_path()
        if not path.exists():
            return baselines
        conn = self._open_read_only(path)
        try:
            for binding in self._bindings.values():
                tname = self._msg_table_name(binding.username)
                try:
                    row = conn.execute(
                        f"SELECT MAX(local_id) FROM [{tname}]"
                    ).fetchone()
                    baselines[binding.route_id] = row[0] if row and row[0] else 0
                except sqlite3.OperationalError:
                    baselines[binding.route_id] = 0
        finally:
            conn.close()
        return baselines

    def max_local_id(self, binding: RouteBinding) -> int:
        """Return the latest local message identifier for one exact route."""
        path = self._msg_db_path()
        if not path.exists():
            return 0
        conn = self._open_read_only(path)
        try:
            table_name = self._msg_table_name(binding.username)
            if not self._message_columns(conn, table_name):
                return 0
            try:
                row = conn.execute(
                    f"SELECT MAX(local_id) FROM [{table_name}]"
                ).fetchone()
            except sqlite3.OperationalError:
                return 0
            return row[0] if row and row[0] is not None else 0
        finally:
            conn.close()

    def read_route_messages(
        self,
        binding: RouteBinding,
        minimum_local_id: int = 0,
        maximum_local_id: int | None = None,
        *,
        limit: int | None = None,
    ) -> list[Observation]:
        """Read one route's inclusive local-id range in ascending order."""
        if maximum_local_id is not None and maximum_local_id < minimum_local_id:
            return []
        self._load_sender_cache()
        path = self._msg_db_path()
        if not path.exists():
            return []
        conn = self._open_read_only(path)
        conn.row_factory = sqlite3.Row
        try:
            rows = self._read_message_rows(
                conn,
                binding,
                minimum_local_id,
                maximum_local_id,
                limit=limit,
            )
            return [self._observation_from_row(binding, row) for row in rows]
        finally:
            conn.close()

    def _context_observations(
        self, binding: RouteBinding, rows: Sequence[sqlite3.Row],
    ) -> list[Observation]:
        budget = MAX_CONTEXT_FORWARD_SOURCE_CHARACTERS
        observations = []
        for row in rows:
            observation = self._observation_from_row(binding, row, forwarded_budget=budget)
            budget -= len(observation.forwarded_markup or "")
            observations.append(observation)
        return observations

    def read_latest_route_message(
        self,
        binding: RouteBinding,
        maximum_local_id: int,
    ) -> Observation | None:
        """Find the newest source-time message at a fixed local-id cutoff."""
        self._load_sender_cache()
        path = self._msg_db_path()
        if maximum_local_id < 1 or not path.exists():
            return None
        conn = self._open_read_only(path)
        conn.row_factory = sqlite3.Row
        try:
            rows = self._read_message_rows(
                conn, binding, 0, maximum_local_id, descending=True, limit=1, chronological=True,
            )
            return self._observation_from_row(binding, rows[0], forwarded_budget=0) if rows else None
        finally:
            conn.close()

    def read_route_message_window(
        self,
        binding: RouteBinding,
        anchor_local_id: int,
        *,
        maximum_local_id: int,
        rows_before: int,
        rows_after: int,
    ) -> list[Observation]:
        """Read bounded neighbours by source time, freezing membership by local_id."""
        if anchor_local_id < 1 or maximum_local_id < anchor_local_id:
            return []
        self._load_sender_cache()
        path = self._msg_db_path()
        if not path.exists():
            return []
        conn = self._open_read_only(path)
        conn.row_factory = sqlite3.Row
        try:
            anchor = self._read_message_rows(conn, binding, anchor_local_id, anchor_local_id, limit=2)
            if len(anchor) != 1:
                return []
            anchor_key = (anchor[0]["create_time"], anchor_local_id)
            before = self._read_message_rows(
                conn,
                binding,
                0,
                maximum_local_id,
                descending=True,
                limit=rows_before,
                chronological=True,
                end_time_key=anchor_key,
            )
            after = self._read_message_rows(
                conn,
                binding,
                0,
                maximum_local_id,
                limit=rows_after,
                chronological=True,
                start_time_key=anchor_key,
            )
            ordered = [*reversed(before), *anchor, *after]
            return self._context_observations(binding, ordered)
        finally:
            conn.close()

    def read_route_message_time_range(
        self,
        binding: RouteBinding,
        start_time_key: tuple[int, int],
        end_time_key: tuple[int, int],
        *,
        maximum_local_id: int,
        limit: int,
    ) -> list[Observation]:
        """Read one inclusive timestamp range without loosening the source cutoff."""
        self._load_sender_cache()
        path = self._msg_db_path()
        if not path.exists():
            return []
        conn = self._open_read_only(path)
        conn.row_factory = sqlite3.Row
        try:
            rows = self._read_message_rows(
                conn, binding, 0, maximum_local_id, limit=limit, chronological=True,
                start_time_key=start_time_key, end_time_key=end_time_key, include_time_bounds=True,
            )
            return self._context_observations(binding, rows)
        finally:
            conn.close()

    def poll_new_messages(
        self,
        baselines: dict[str, int],
    ) -> Iterator[Observation]:
        """Yield observations for messages newer than the baseline.

        Parameters
        ----------
        baselines
            Mapping of ``route_id`` to the last-processed ``local_id``.
            Messages with ``local_id <= baseline`` are skipped.

        Yields
        ------
        Observation
            One per new message, in chronological order within each route.
        """
        self._load_sender_cache()
        path = self._msg_db_path()
        if not path.exists():
            return
        conn = self._open_read_only(path)
        conn.row_factory = sqlite3.Row
        try:
            for binding in self._bindings.values():
                baseline = baselines.get(binding.route_id, 0)
                rows = self._read_message_rows(conn, binding, baseline + 1, None)
                yield from (
                    self._observation_from_row(binding, row) for row in rows
                )
        finally:
            conn.close()

    def get_route_identity(self, binding: RouteBinding) -> dict[str, Any]:
        """Build an identity dict for route enrollment verification."""
        identity: dict[str, Any] = {
            "chat_name": binding.exact_title,
            "chat_type": binding.chat_type,
            "username": binding.username,
            "owner_account_key": binding.owner_account_key,
        }
        # For groups, try to get member count
        if binding.chat_type == "group":
            path = self._contact_db_path()
            if path.exists():
                conn = self._open_read_only(path)
                try:
                    row = conn.execute(
                        "SELECT id FROM contact WHERE username = ?",
                        (binding.username,),
                    ).fetchone()
                    if row:
                        # Count chatroom members
                        count = conn.execute(
                            "SELECT COUNT(*) FROM chatroom_member WHERE chatroom_id = ?",
                            (row[0],),
                        ).fetchone()
                        if count:
                            identity["group_member_count"] = count[0]
                except sqlite3.OperationalError:
                    pass
                finally:
                    conn.close()
        return identity
