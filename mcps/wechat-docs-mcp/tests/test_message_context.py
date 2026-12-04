from __future__ import annotations

import hashlib
import io
import json
import sqlite3
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from wechat_docs_mcp.attachments import AttachmentRegistry
from wechat_docs_mcp.context_attachments import ContextAttachmentResolver
from wechat_docs_mcp.context_tokens import ContextTokenCodec
from wechat_docs_mcp.db_observer import DbObserver, RouteBinding
from wechat_docs_mcp.ledger import EventLedger, LedgerError
from wechat_docs_mcp.message_context import MessageContextReader


OWNER_KEY = "synthetic-owner-account"
OWNER_USERNAME = "wxid_synthetic_owner"
ROUTE_USERNAME = "wxid_synthetic_friend"
OTHER_USERNAME = "wxid_same_title_other"
ROUTE_ID = "route-context"
OTHER_ROUTE_ID = "route-context-same-title"
SUBSCRIPTION_ID = "subscription-context"
SECOND_SUBSCRIPTION_ID = "subscription-context-second"
DISABLED_SUBSCRIPTION_ID = "subscription-context-disabled"
OTHER_SUBSCRIPTION_ID = "subscription-context-other-route"
TITLE = "Synthetic Same Title"


def _sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _message_table(username: str) -> str:
    return "Msg_" + hashlib.md5(username.encode("utf-8")).hexdigest()


def _create_message_table(connection: sqlite3.Connection, username: str) -> str:
    table = _message_table(username)
    connection.execute(
        f"""
        CREATE TABLE [{table}] (
          local_id INTEGER,
          server_id INTEGER,
          local_type INTEGER,
          sort_seq INTEGER,
          real_sender_id INTEGER,
          create_time INTEGER,
          status INTEGER,
          origin_source INTEGER,
          source TEXT,
          message_content TEXT,
          WCDB_CT_message_content INTEGER DEFAULT 0,
          WCDB_CT_source INTEGER DEFAULT 0
        )
        """
    )
    return table


def _make_decrypted_tree(root: Path) -> Path:
    message_dir = root / "message"
    contact_dir = root / "contact"
    message_dir.mkdir(parents=True)
    contact_dir.mkdir(parents=True)

    image_md5 = "a" * 32
    sticker_md5 = "b" * 32
    file_md5 = "c" * 32
    connection = sqlite3.connect(message_dir / "message_0.db")
    try:
        connection.executescript(
            f"""
            CREATE TABLE Name2Id(user_name TEXT,is_session INTEGER DEFAULT 0);
            INSERT INTO Name2Id VALUES('{ROUTE_USERNAME}',1);
            INSERT INTO Name2Id VALUES('{OWNER_USERNAME}',0);
            INSERT INTO Name2Id VALUES('{OTHER_USERNAME}',1);
            """
        )
        table = _create_message_table(connection, ROUTE_USERNAME)
        other_table = _create_message_table(connection, OTHER_USERNAME)
        connection.executemany(
            f"""
            INSERT INTO [{table}] (
              local_id,server_id,local_type,sort_seq,real_sender_id,create_time,
              status,origin_source,source,message_content,
              WCDB_CT_message_content,WCDB_CT_source
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            [
                (1, 1001, 1, 1, 1, 1_700_000_001, 3, 2, "", "Earlier question", 0, 0),
                (2, 1002, 1, 2, 2, 1_700_000_002, 2, 1, "", "Tomorrow at four?", 0, 0),
                (3, 1003, 1, 3, 1, 1_700_000_003, 3, 2, "", "应该可以", 0, 0),
                (
                    4,
                    1004,
                    3,
                    4,
                    1,
                    1_700_000_004,
                    3,
                    2,
                    "",
                    f'<msg><img md5="{image_md5}" hdlength="2048" width="640" height="480"/></msg>',
                    0,
                    0,
                ),
                (
                    5,
                    1005,
                    47,
                    5,
                    1,
                    1_700_000_005,
                    3,
                    2,
                    "",
                    f'<msg><emoji md5="{sticker_md5}" len="512" width="128" height="64"/></msg>',
                    0,
                    0,
                ),
                (
                    6,
                    1006,
                    49,
                    6,
                    1,
                    1_700_000_006,
                    3,
                    2,
                    "",
                    "<msg><appmsg><type>6</type><title>notes.pdf</title><md5>"
                    + file_md5
                    + "</md5><appattach><totallen>3072</totallen><fileext>pdf</fileext>"
                    "</appattach></appmsg></msg>",
                    0,
                    0,
                ),
                (7, 1007, 1, 7, 1, 1_700_000_007, 3, 2, "", "Tail message", 0, 0),
            ],
        )
        connection.execute(
            f"""
            INSERT INTO [{other_table}] VALUES
              (1,2001,1,1,3,1700000100,3,2,'','Other route message',0,0)
            """
        )
        connection.commit()
    finally:
        connection.close()

    connection = sqlite3.connect(contact_dir / "contact.db")
    try:
        connection.executescript(
            f"""
            CREATE TABLE contact(id INTEGER,username TEXT,nick_name TEXT,local_type INTEGER);
            INSERT INTO contact VALUES(1,'{ROUTE_USERNAME}','Synthetic Friend',1);
            INSERT INTO contact VALUES(2,'{OWNER_USERNAME}','Synthetic Owner',1);
            INSERT INTO contact VALUES(3,'{OTHER_USERNAME}','Other Same Title',1);
            """
        )
        connection.commit()
    finally:
        connection.close()
    return root


def _binding_document() -> dict[str, Any]:
    return {
        "schemaVersion": 2,
        "ownerAccountKey": OWNER_KEY,
        "routes": [
            {
                "route_id": ROUTE_ID,
                "display_title": TITLE,
                "chat_type": "friend",
                "username": ROUTE_USERNAME,
                "state": "active",
                "outbound": {"enabled": False},
            },
            {
                "route_id": OTHER_ROUTE_ID,
                "display_title": TITLE,
                "chat_type": "friend",
                "username": OTHER_USERNAME,
                "state": "active",
                "outbound": {"enabled": False},
            },
        ],
        "subscriptions": [
            {
                "subscription_id": SUBSCRIPTION_ID,
                "route_id": ROUTE_ID,
                "conversation_id": "conversation-a",
                "generation": 1,
                "state": "active",
                "listen_capability": True,
                "send_capability": False,
                "context_read_capability": True,
                "policy_ref": "context-test-policy",
            },
            {
                "subscription_id": SECOND_SUBSCRIPTION_ID,
                "route_id": ROUTE_ID,
                "conversation_id": "conversation-b",
                "generation": 1,
                "state": "active",
                "listen_capability": True,
                "send_capability": False,
                "context_read_capability": True,
                "policy_ref": "context-test-policy",
            },
            {
                "subscription_id": DISABLED_SUBSCRIPTION_ID,
                "route_id": ROUTE_ID,
                "conversation_id": "conversation-disabled",
                "generation": 1,
                "state": "active",
                "listen_capability": True,
                "send_capability": False,
                "context_read_capability": False,
                "policy_ref": "context-test-policy",
            },
            {
                "subscription_id": OTHER_SUBSCRIPTION_ID,
                "route_id": OTHER_ROUTE_ID,
                "conversation_id": "conversation-other",
                "generation": 1,
                "state": "active",
                "listen_capability": True,
                "send_capability": False,
                "context_read_capability": True,
                "policy_ref": "context-test-policy",
            },
        ],
    }


def _bindings() -> list[RouteBinding]:
    return [
        RouteBinding(ROUTE_ID, TITLE, "friend", ROUTE_USERNAME, OWNER_USERNAME),
        RouteBinding(OTHER_ROUTE_ID, TITLE, "friend", OTHER_USERNAME, OWNER_USERNAME),
    ]


def _ledger_state(ledger: EventLedger) -> dict[str, list[tuple[Any, ...]]]:
    connection = ledger._connect()
    try:
        return {
            table: [tuple(row) for row in connection.execute(f"SELECT * FROM [{table}] ORDER BY rowid")]
            for table in (
                "routes",
                "subscriptions",
                "events",
                "event_deliveries",
                "subscription_wakes",
                "attachments",
                "attachment_transfers",
            )
        }
    finally:
        connection.close()


@pytest.fixture()
def context_fixture(tmp_path: Path) -> dict[str, Any]:
    decrypted = _make_decrypted_tree(tmp_path / "decrypted")
    ledger = EventLedger(tmp_path / "events.sqlite3")
    ledger.register_route(
        ROUTE_ID,
        profile="test",
        state="active",
        owner_account_key=OWNER_KEY,
        username=ROUTE_USERNAME,
        chat_type="friend",
        display_title=TITLE,
    )
    ledger.register_route(
        OTHER_ROUTE_ID,
        profile="test",
        state="active",
        owner_account_key=OWNER_KEY,
        username=OTHER_USERNAME,
        chat_type="friend",
        display_title=TITLE,
    )
    ledger.register_subscription(
        ROUTE_ID,
        "conversation-a",
        1,
        subscription_id=SUBSCRIPTION_ID,
        context_read_capability=True,
        policy_ref="context-test-policy",
    )
    observer = DbObserver(decrypted, _bindings())
    anchor_observation = observer.read_route_messages(
        _bindings()[0], minimum_local_id=3, maximum_local_id=3
    )[0]
    event = ledger.ingest_event(
        ROUTE_ID,
        anchor_observation.source_fingerprint,
        anchor_observation.event_type,
        anchor_observation.payload,
        anchor_observation.occurred_at,
        anchor_observation.sensitivity,
    )
    ledger.register_subscription(
        ROUTE_ID,
        "conversation-b",
        1,
        subscription_id=SECOND_SUBSCRIPTION_ID,
        context_read_capability=True,
        policy_ref="context-test-policy",
    )
    ledger.register_subscription(
        ROUTE_ID,
        "conversation-disabled",
        1,
        subscription_id=DISABLED_SUBSCRIPTION_ID,
    )
    ledger.register_subscription(
        OTHER_ROUTE_ID,
        "conversation-other",
        1,
        subscription_id=OTHER_SUBSCRIPTION_ID,
        context_read_capability=True,
        policy_ref="context-test-policy",
    )
    clock = [1_800_000_000]
    codec = ContextTokenCodec(b"context-test-secret-32-bytes-minimum", now=lambda: clock[0])
    binding_document = _binding_document()
    reader = MessageContextReader(
        ledger,
        binding_document,
        _bindings(),
        decrypted,
        codec,
        active_owner_account_key_sha256=_sha256_text(OWNER_KEY),
    )
    resolver = ContextAttachmentResolver(
        ledger,
        binding_document,
        _bindings(),
        decrypted,
        codec,
        active_owner_account_key_sha256=_sha256_text(OWNER_KEY),
    )
    return {
        "ledger": ledger,
        "reader": reader,
        "resolver": resolver,
        "codec": codec,
        "clock": clock,
        "event_id": event["event_id"],
        "decrypted": decrypted,
        "tmp_path": tmp_path,
        "binding_document": binding_document,
    }


def _full_slice(fixture: dict[str, Any]) -> dict[str, Any]:
    return fixture["reader"].read(
        SUBSCRIPTION_ID,
        anchor_event_id=fixture["event_id"],
        before=2,
        after=4,
    )


def _insert_synthetic_history(
    fixture: dict[str, Any],
    local_id: int,
    occurred_at: int,
    content: str,
    *,
    local_type: int = 1,
    origin_source: int = 3,
) -> None:
    db_path = fixture["decrypted"] / "message" / "message_0.db"
    table = _message_table(ROUTE_USERNAME)
    connection = sqlite3.connect(db_path)
    try:
        connection.execute(
            f"INSERT INTO [{table}] VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (local_id, 10_000 + local_id, local_type, local_id, 1, occurred_at, 0, origin_source, "", content, 0, 0),
        )
        connection.commit()
    finally:
        connection.close()


def test_new_self_service_subscription_can_read_latest_history_without_delivery(
    context_fixture: dict[str, Any],
) -> None:
    fixture = context_fixture
    private_route = next(entry for entry in fixture["binding_document"]["routes"] if entry["route_id"] == ROUTE_ID)
    private_route["selfServeReadOnly"] = {
        "enabled": True,
        "audience": "local_mcp",
        "context_read_capability": True,
        "allowed_hosts": ["antigravity"],
        "policy_ref": "synthetic-shared-context",
    }
    ledger = fixture["ledger"]
    created = ledger.register_subscription(
        ROUTE_ID,
        "conversation-new-history",
        1,
        target_host="antigravity",
        context_read_capability=True,
        policy_ref="self-serve-context:synthetic-shared-context",
    )
    subscription_id = created["subscription_id"]
    _insert_synthetic_history(fixture, 8, 1_699_999_999, "Older imported source row")
    initial_state = _ledger_state(ledger)

    first = fixture["reader"].read(subscription_id, latest=True, before=6, max_messages=2)
    assert [message["local_id"] for message in first["messages"]] == [1, 2]
    assert first["continuation_cursor"]
    _insert_synthetic_history(fixture, 9, 1_700_000_009, "After the first page")
    rest = fixture["reader"].read(
        subscription_id, latest=True, before=6, continuation_cursor=first["continuation_cursor"],
    )
    assert [message["local_id"] for message in rest["messages"]] == [3, 4, 5, 6, 7]
    image = next(message for message in rest["messages"] if message["kind"] == "image")
    attachment_ref = image["attachment"]["attachment_ref"]
    assert fixture["resolver"].resolve(subscription_id, attachment_ref)["kind"] == "image"
    assert _ledger_state(ledger) == initial_state

    private_route["selfServeReadOnly"]["enabled"] = False
    with pytest.raises(LedgerError) as context_denied:
        fixture["reader"].read(subscription_id, latest=True)
    assert context_denied.value.code == "CONTEXT_PRIVATE_POLICY_UNVERIFIED"
    with pytest.raises(LedgerError) as attachment_denied:
        fixture["resolver"].resolve(subscription_id, attachment_ref)
    assert attachment_denied.value.code == "CONTEXT_PRIVATE_POLICY_UNVERIFIED"


def test_default_phone_sync_history_does_not_widen_explicit_directions(
    context_fixture: dict[str, Any],
) -> None:
    _insert_synthetic_history(context_fixture, 30, 1_700_000_002, "Imported older message")
    _insert_synthetic_history(context_fixture, 31, 1_700_000_003, "Unrelated unresolved source", origin_source=0)
    original = _ledger_state(context_fixture["ledger"])
    reader = context_fixture["reader"]
    args = {"anchor_event_id": context_fixture["event_id"], "before": 3, "after": 3}
    default = reader.read(SUBSCRIPTION_ID, **args)
    assert [item["local_id"] for item in default["messages"]][:4] == [1, 2, 30, 3]
    imported = next(item for item in default["messages"] if item["local_id"] == 30)
    assert imported["direction"] == "unknown"
    assert imported["message_source"] == "wechat_phone_sync"
    assert imported["event_id"] is None
    assert all(item["local_id"] != 31 for item in default["messages"])
    ordinary = reader.read(SUBSCRIPTION_ID, **args, include_directions=["inbound", "outbound"])
    assert not {30, 31}.intersection(item["local_id"] for item in ordinary["messages"])
    unknown = reader.read(SUBSCRIPTION_ID, **args, include_directions=["unknown"])
    assert [item["local_id"] for item in unknown["messages"]] == [30, 31]
    assert _ledger_state(context_fixture["ledger"]) == original


def test_sync_time_range_continuation_uses_cutoff_and_rejects_legacy_order(
    context_fixture: dict[str, Any],
) -> None:
    _insert_synthetic_history(context_fixture, 40, 1_700_000_002, "Synchronized before anchor")
    _insert_synthetic_history(context_fixture, 41, 1_700_000_003, "Same time after anchor")
    reader = context_fixture["reader"]
    nearby = reader.read(
        SUBSCRIPTION_ID, anchor_event_id=context_fixture["event_id"], before=1, after=1,
    )
    assert [row["local_id"] for row in nearby["messages"]] == [40, 3, 41]
    assert nearby["source_order"] == "source_time_then_local_id_ascending"
    range_args = {
        "start_anchor": nearby["messages"][0]["message_ref"],
        "end_anchor": context_fixture["event_id"],
        "max_messages": 1,
    }
    first = reader.read(SUBSCRIPTION_ID, **range_args)
    assert [item["local_id"] for item in first["messages"]] == [40]
    assert first["source_cutoff_local_id"] == 41
    _insert_synthetic_history(context_fixture, 42, 1_700_000_002, "Added beyond frozen cutoff")
    second = reader.read(SUBSCRIPTION_ID, **range_args, continuation_cursor=first["continuation_cursor"])
    assert [item["local_id"] for item in second["messages"]] == [3]
    assert second["remaining_count"] == 0
    codec = context_fixture["codec"]
    old_claims = codec.decode_cursor(first["continuation_cursor"])
    old_claims.pop("context_query_version")
    legacy = codec.encode_cursor(old_claims)
    with pytest.raises(LedgerError) as error:
        reader.read(SUBSCRIPTION_ID, **range_args, continuation_cursor=legacy)
    assert error.value.code == "CONTEXT_CURSOR_MISMATCH"


def test_forwarded_record_reads_text_and_names_without_nested_attachment_refs(
    context_fixture: dict[str, Any],
) -> None:
    card = (
        "<msg><appmsg><type>19</type><title>Shared chat</title><recorditem><![CDATA["
        "<recordinfo><datalist>"
        '<dataitem datatype="1"><sourcename>Test colleague</sourcename>'
        "<sourcetime>2025-01-03 08:30</sourcetime><datadesc>Synthetic forwarded text</datadesc></dataitem>"
        '<dataitem datatype="2"><sourcename>Test colleague</sourcename><datatitle>demo.png</datatitle></dataitem>'
        '<dataitem datatype="8"><datatitle>demo.pdf</datatitle><datafmt>pdf</datafmt></dataitem>'
        "</datalist></recordinfo>]]></recorditem></appmsg></msg>"
    )
    _insert_synthetic_history(context_fixture, 32, 1_700_000_003, card, local_type=49)
    reader = context_fixture["reader"]
    args = {"anchor_event_id": context_fixture["event_id"], "before": 0, "after": 1}
    original = _ledger_state(context_fixture["ledger"])
    result = reader.read(SUBSCRIPTION_ID, **args)
    message = result["messages"][-1]
    assert message["visible_text"] == "Shared chat"
    record = message["forwarded_record"]
    assert [row["kind"] for row in record["items"]] == ["text", "image", "file"]
    assert record["items"][0]["source_time"] == "2025-01-03 08:30"
    assert record["items"][0]["text"] == "Synthetic forwarded text"
    assert record["items"][2]["filename"] == "demo.pdf"
    assert record["items"][2]["attachment"] == {"state": "not_located"}
    assert "attachment_ref" not in json.dumps(record)
    compact = reader.read(SUBSCRIPTION_ID, **args, max_chars=28)
    assert compact["used_characters"] <= 28
    assert compact["messages"][-1]["forwarded_record"]["truncated"] is True
    text_only = reader.read(SUBSCRIPTION_ID, **args, text_only=True)
    assert not any("forwarded_record" in item for item in text_only["messages"])
    assert _ledger_state(context_fixture["ledger"]) == original


def _forwarded_test_asset(format_name: str, size: tuple[int, int]) -> bytes:
    buffer = io.BytesIO()
    with Image.new("RGB", size, "purple") as image:
        image.save(buffer, format=format_name)
    return buffer.getvalue()


def _forwarded_test_digest(data: bytes) -> str:
    return hashlib.md5(data, usedforsecurity=False).hexdigest()


@pytest.fixture()
def forwarded_fixture(context_fixture: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    from wechat_docs_mcp import server

    original = _forwarded_test_asset("PNG", (64, 48))
    thumb = _forwarded_test_asset("JPEG", (16, 12))
    document = _forwarded_test_asset("PDF", (48, 36))
    card = (
        "<msg><appmsg><type>19</type><title>Shared attachments</title><recorditem>"
        "<recordinfo><datalist>"
        f'<dataitem datatype="02"><datafmt>png</datafmt><datatitle>sample.png</datatitle>'
        f"<fullmd5>{_forwarded_test_digest(original).upper()}</fullmd5><datasize>{len(original)}</datasize>"
        f"<thumbfullmd5>{_forwarded_test_digest(thumb)}</thumbfullmd5><thumbsize>{len(thumb)}</thumbsize>"
        "<dataurl>https://example.invalid/unused</dataurl></dataitem>"
        '<dataitem datatype="17"><recordinfo><datalist>'
        f'<dataitem datatype="8"><datatitle>sample.pdf</datatitle><datafmt>pdf</datafmt>'
        f"<fullmd5>{_forwarded_test_digest(document)}</fullmd5><datasize>{len(document)}</datasize>"
        "</dataitem></datalist></recordinfo></dataitem></datalist></recordinfo>"
        "</recorditem></appmsg></msg>"
    )
    _insert_synthetic_history(context_fixture, 33, 1_700_000_051, card, local_type=49)
    result = context_fixture["reader"].read(SUBSCRIPTION_ID, latest=True, before=0)
    record = result["messages"][0]["forwarded_record"]
    image_attachment = record["items"][0]["attachment"]
    file_attachment = record["items"][1]["items"][0]["attachment"]
    assert record["returned_item_count"] == 3
    assert image_attachment["item_path"] == [1]
    assert image_attachment["preview_declared"] is True
    assert file_attachment["item_path"] == [2, 1]
    assert file_attachment["preview_declared"] is False
    assert "example.invalid" not in json.dumps(record)
    image_ref = image_attachment["attachment_ref"]
    file_ref = file_attachment["attachment_ref"]
    image_metadata = context_fixture["resolver"].resolve(SUBSCRIPTION_ID, image_ref)
    export_root = context_fixture["tmp_path"] / "exports"
    scope_dir = export_root / image_metadata["owner_account_key_sha256"] / image_metadata["route_identity_sha256"]
    scope_dir.mkdir(parents=True)
    monkeypatch.setenv("WECHAT_DOCS_MCP_FORWARDED_EXPORT_ROOT", str(export_root))
    monkeypatch.setattr(server, "ledger", lambda **_: context_fixture["ledger"])
    monkeypatch.setattr(server, "context_attachment_resolver", lambda _: context_fixture["resolver"])
    monkeypatch.setattr(server, "ATTACHMENT_INTAKE_ROOT", context_fixture["tmp_path"] / "intake")
    monkeypatch.setattr(server, "ATTACHMENT_DERIVED_ROOT", context_fixture["tmp_path"] / "derived")
    monkeypatch.setattr(server, "ATTACHMENT_UPLOAD_ROOT", context_fixture["tmp_path"] / "uploads")

    def ordinary_source_must_not_be_used(_: EventLedger) -> None:
        raise AssertionError("forwarded items must not enter the ordinary attachment source")

    monkeypatch.setattr(server, "attachment_source_resolver", ordinary_source_must_not_be_used)
    return {
        **context_fixture,
        "server": server,
        "card": card,
        "scope_dir": scope_dir,
        "image_ref": image_ref,
        "file_ref": file_ref,
        "original": original,
        "thumb": thumb,
        "document": document,
    }


def _forwarded_export_path(fixture: dict[str, Any], kind: str, data: bytes) -> Path:
    return fixture["scope_dir"] / f"{kind}-{_forwarded_test_digest(data)}-{len(data)}"


def test_forwarded_image_previews_but_never_downloads_thumbnail_as_original(
    forwarded_fixture: dict[str, Any],
) -> None:
    fixture = forwarded_fixture
    server = fixture["server"]
    image_ref = fixture["image_ref"]
    original_state = _ledger_state(fixture["ledger"])
    with pytest.raises(LedgerError) as missing:
        server.wechat_read_image(SUBSCRIPTION_ID, image_ref)
    assert missing.value.code == "FORWARDED_EXPORT_NOT_AVAILABLE"
    _forwarded_export_path(fixture, "image", fixture["thumb"]).write_bytes(fixture["thumb"])
    preview = server.wechat_read_image(SUBSCRIPTION_ID, image_ref)
    preview_info = preview.structured_content["originals"][0]
    assert preview_info["quality"] == "preview"
    assert preview_info["matches_event_original"] is False
    assert preview_info["sha256"] == hashlib.sha256(fixture["thumb"]).hexdigest()
    assert preview.content[1].type == "image"
    assert preview_info["event_original_byte_count"] == len(fixture["original"])
    with pytest.raises(LedgerError) as original_only:
        server.wechat_read_image(SUBSCRIPTION_ID, image_ref, mode="original")
    assert original_only.value.code == "FORWARDED_EXPORT_NOT_AVAILABLE"
    with pytest.raises(LedgerError) as download:
        server.wechat_attachment_download(SUBSCRIPTION_ID, "", image_ref, "strict-original")
    assert download.value.code == "FORWARDED_EXPORT_NOT_AVAILABLE"
    _forwarded_export_path(fixture, "image", fixture["original"]).write_bytes(fixture["original"])
    original = server.wechat_read_image(SUBSCRIPTION_ID, image_ref, mode="original")
    original_info = original.structured_content["originals"][0]
    assert original_info["matches_event_original"] is True
    assert original_info["sha256"] == hashlib.sha256(fixture["original"]).hexdigest()
    assert Path(original_info["local_path"]).suffix == ".png"
    original_state.pop("attachment_transfers")
    current_state = _ledger_state(fixture["ledger"])
    current_state.pop("attachment_transfers")
    assert current_state == original_state


def test_forwarded_nested_pdf_uses_existing_download_and_page_reader(
    forwarded_fixture: dict[str, Any],
) -> None:
    fixture = forwarded_fixture
    server = fixture["server"]
    file_ref = fixture["file_ref"]
    document = fixture["document"]
    _forwarded_export_path(fixture, "file", document).write_bytes(document)
    download = server.wechat_attachment_download(SUBSCRIPTION_ID, "", file_ref, "pdf")
    downloaded = Path(download["local_path"])
    assert downloaded.name == "sample.pdf"
    assert downloaded.read_bytes() == document
    assert download["sha256"] == hashlib.sha256(document).hexdigest()
    assert json.loads(download["result_json"])["matches_event_original"] is True
    with pytest.raises(LedgerError) as repeated:
        server.wechat_attachment_download(SUBSCRIPTION_ID, "", file_ref, "pdf")
    assert repeated.value.code == "DEDUPE_KEY_CONFLICT"
    with pytest.raises(LedgerError) as mismatched_event:
        server.wechat_attachment_download(SUBSCRIPTION_ID, fixture["event_id"], file_ref, "unrelated")
    assert mismatched_event.value.code == "ATTACHMENT_FORWARDED_DOWNLOAD_SCOPE"
    ordinary_ref = next(
        item["attachment"]["attachment_ref"]
        for item in _full_slice(fixture)["messages"] if item["kind"] == "image"
    )
    with pytest.raises(LedgerError) as ordinary:
        server.wechat_attachment_download(SUBSCRIPTION_ID, "", ordinary_ref, "ordinary")
    assert ordinary.value.code == "ATTACHMENT_FORWARDED_DOWNLOAD_SCOPE"
    visual = server.wechat_read_attachments(
        SUBSCRIPTION_ID, [file_ref], pages={file_ref: [1]}, include_image_blocks=False,
    )
    assert Path(visual.structured_content["returned"][0]["rendered_path"]).is_file()
    assert len(visual.content) == 1


def test_forwarded_media_cannot_use_other_subscriptions_and_rechecks_parent(
    forwarded_fixture: dict[str, Any],
) -> None:
    fixture = forwarded_fixture
    image_ref = fixture["image_ref"]
    server = fixture["server"]
    _forwarded_export_path(fixture, "image", fixture["original"]).write_bytes(fixture["original"])
    server.wechat_read_image(SUBSCRIPTION_ID, image_ref)
    for subscription in (SECOND_SUBSCRIPTION_ID, OTHER_SUBSCRIPTION_ID):
        with pytest.raises(LedgerError) as crossed:
            server.wechat_read_image(subscription, image_ref)
        assert crossed.value.code == "ATTCTX_SCOPE_MISMATCH"
    index = len("attctx_") + 6
    tampered = image_ref[:index] + ("B" if image_ref[index] == "A" else "A") + image_ref[index + 1:]
    with pytest.raises(LedgerError) as unsigned:
        server.wechat_read_image(SUBSCRIPTION_ID, tampered)
    assert unsigned.value.code == "TOKEN_INVALID"
    codec = fixture["codec"]
    malformed = codec.decode_attachment_ref(image_ref)
    malformed["forwarded_item_path"] = [True]
    invalid_path = codec.encode_attachment_ref(malformed, ttl_seconds=60)
    with pytest.raises(LedgerError) as invalid:
        server.wechat_read_image(SUBSCRIPTION_ID, invalid_path)
    assert invalid.value.code == "ATTCTX_TOKEN_INVALID"
    message_db = fixture["decrypted"] / "message" / "message_0.db"
    with sqlite3.connect(message_db) as connection:
        connection.execute(
            f"UPDATE [{_message_table(ROUTE_USERNAME)}] SET message_content=? WHERE local_id=33",
            (fixture["card"].replace("<datatitle>sample.png", "<datatitle>different.png"),),
        )
    with pytest.raises(LedgerError) as changed:
        server.wechat_read_image(SUBSCRIPTION_ID, image_ref)
    assert changed.value.code == "ATTCTX_SOURCE_DRIFT"


@pytest.mark.parametrize("kind", ("image", "file"))
def test_forwarded_export_mismatch_is_not_materialized(
    forwarded_fixture: dict[str, Any], kind: str,
) -> None:
    fixture = forwarded_fixture
    data = fixture["thumb"] if kind == "image" else fixture["document"]
    export_path = _forwarded_export_path(fixture, kind, data)
    export_path.write_bytes(b"?" * len(data))
    with pytest.raises(LedgerError) as mismatched:
        if kind == "image":
            fixture["server"].wechat_read_image(SUBSCRIPTION_ID, fixture["image_ref"])
        else:
            fixture["server"].wechat_attachment_download(
                SUBSCRIPTION_ID, "", fixture["file_ref"], "bad-file"
            )
    assert mismatched.value.code == "FORWARDED_EXPORT_INTEGRITY_MISMATCH"
    transfers = _ledger_state(fixture["ledger"])["attachment_transfers"]
    assert len(transfers) == 1
    assert not list((fixture["tmp_path"] / "intake").rglob("*.partial"))


def _encode_v2_dat(plain: bytes, aes_key: bytes, xor_key: int) -> bytes:
    import struct
    from Crypto.Cipher import AES
    from Crypto.Util.Padding import pad

    aes_size = min(1024, len(plain))
    xor_size = min(16, max(0, len(plain) - aes_size))
    aes_cipher = AES.new(aes_key, AES.MODE_ECB).encrypt(pad(plain[:aes_size], AES.block_size))
    raw_mid = plain[aes_size : len(plain) - xor_size]
    xor_tail = bytes(byte ^ xor_key for byte in plain[len(plain) - xor_size :])
    return b"\x07\x08V2\x08\x07" + struct.pack("<LL", aes_size, xor_size) + b"\x00" + aes_cipher + raw_mid + xor_tail


def _seed_local_rec_hardlink_db(
    decrypted: Path,
    username_md5: str,
    month: str,
    *,
    image_rows: list[tuple[str, int, str, int, bytes]] = (),
    file_rows: list[tuple[str, int, str, int, bytes]] = (),
) -> None:
    hardlink_dir = decrypted / "hardlink"
    hardlink_dir.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(hardlink_dir / "hardlink.db") as conn:
        conn.execute("CREATE TABLE dir2id (rowid INTEGER PRIMARY KEY, username TEXT)")
        conn.execute("INSERT INTO dir2id (rowid, username) VALUES (1, ?), (2, ?), (3, ?)", (username_md5, month, "0" * 32))
        conn.execute(
            "CREATE TABLE image_hardlink_info_v4 (md5 TEXT, type INTEGER, file_name TEXT, file_size INTEGER, dir1 INTEGER, dir2 INTEGER, extra_buffer BLOB)"
        )
        for md5, hl_type, fname, fsize, eb in image_rows:
            conn.execute(
                "INSERT INTO image_hardlink_info_v4 VALUES (?,?,?,?,?,?,?)",
                (md5, hl_type, fname, fsize, 1 if hl_type == 4 else 3, 2, eb),
            )
        conn.execute(
            "CREATE TABLE file_hardlink_info_v4 (md5 TEXT, type INTEGER, file_name TEXT, file_size INTEGER, dir1 INTEGER, dir2 INTEGER, extra_buffer BLOB)"
        )
        for md5, hl_type, fname, fsize, eb in file_rows:
            conn.execute(
                "INSERT INTO file_hardlink_info_v4 VALUES (?,?,?,?,?,?,?)",
                (md5, hl_type, fname, fsize, 1, 2, eb),
            )
        conn.commit()


def test_forwarded_local_rec_v2_image_decrypts_original_and_preview(
    forwarded_fixture: dict[str, Any], monkeypatch: pytest.MonkeyPatch,
) -> None:
    from datetime import datetime
    from wechat_docs_mcp.image_key_manager import ImageKeyManager, ImageKeyMaterial
    from wechat_docs_mcp.wechat_attachment_source import WechatAttachmentSourceResolver

    fixture = forwarded_fixture
    server = fixture["server"]
    monkeypatch.delenv("WECHAT_DOCS_MCP_FORWARDED_EXPORT_ROOT", raising=False)
    account_root = fixture["tmp_path"] / "wechat_account"
    key_root = fixture["tmp_path"] / "img_keys"
    owner_sha = fixture["resolver"].resolve(SUBSCRIPTION_ID, fixture["image_ref"])["owner_account_key_sha256"]
    aes_key = b"AbCdEf0123456789"
    xor_key = 0x5A
    ImageKeyManager(key_root)._persist(
        ImageKeyMaterial(aes_key=aes_key, xor_key=xor_key, source="account_cache", owner_account_key_sha256=owner_sha),
        validated_content_md5=_forwarded_test_digest(fixture["original"]),
    )
    username_md5 = hashlib.md5(ROUTE_USERNAME.encode("utf-8")).hexdigest()
    # Parent card create_time in context_fixture is 1775000300
    with sqlite3.connect(fixture["decrypted"] / "message" / "message_0.db") as conn:
        create_time = int(conn.execute(f"SELECT create_time FROM [{_message_table(ROUTE_USERNAME)}] WHERE local_id=33").fetchone()[0])
    month = datetime.fromtimestamp(create_time).strftime("%Y-%m")
    rec_id = "a9051d779e8d6884"
    eb = b"\n\x10" + rec_id.encode("ascii") + b"\x10\x01"
    orig_md5 = _forwarded_test_digest(fixture["original"])
    _seed_local_rec_hardlink_db(
        fixture["decrypted"],
        username_md5,
        month,
        image_rows=[
            (orig_md5, 1, "decoy.dat", len(fixture["original"]), b""),
            (orig_md5, 4, "0", len(fixture["original"]), eb),
        ],
    )
    rec_img_dir = account_root / "msg" / "attach" / username_md5 / month / "Rec" / rec_id / "Img"
    rec_img_dir.mkdir(parents=True, exist_ok=True)
    resolver = WechatAttachmentSourceResolver(
        fixture["ledger"],
        fixture["resolver"].authorizer.binding_document,
        fixture["decrypted"],
        account_root,
        image_key_root=key_root,
        active_owner_account_key_sha256=owner_sha,
    )
    monkeypatch.setattr(server, "attachment_source_resolver", lambda _ledger: resolver)

    # 1. Neither original nor thumb cached -> clear ATTACHMENT_FORWARDED_NOT_CACHED
    with pytest.raises(LedgerError) as not_cached:
        server.wechat_read_image(SUBSCRIPTION_ID, fixture["image_ref"])
    assert not_cached.value.code == "ATTACHMENT_FORWARDED_NOT_CACHED"

    # 2. Only encrypted thumb cached -> auto returns preview; original & download refuse preview
    (rec_img_dir / "0_t").write_bytes(_encode_v2_dat(fixture["thumb"], aes_key, xor_key))
    preview = server.wechat_read_image(SUBSCRIPTION_ID, fixture["image_ref"], mode="auto")
    p_info = preview.structured_content["originals"][0]
    assert p_info["quality"] == "preview"
    assert p_info["matches_event_original"] is False
    assert p_info["sha256"] == hashlib.sha256(fixture["thumb"]).hexdigest()
    with pytest.raises(LedgerError) as strict_orig:
        server.wechat_read_image(SUBSCRIPTION_ID, fixture["image_ref"], mode="original")
    assert strict_orig.value.code == "ATTACHMENT_FORWARDED_NOT_CACHED"
    with pytest.raises(LedgerError) as strict_dl:
        server.wechat_attachment_download(SUBSCRIPTION_ID, "", fixture["image_ref"], "dl-no-preview")
    assert strict_dl.value.code == "ATTACHMENT_FORWARDED_NOT_CACHED"

    # 3. Encrypted original cached -> original & download decrypt exact original PNG
    (rec_img_dir / "0").write_bytes(_encode_v2_dat(fixture["original"], aes_key, xor_key))
    original = server.wechat_read_image(SUBSCRIPTION_ID, fixture["image_ref"], mode="original")
    o_info = original.structured_content["originals"][0]
    assert o_info["quality"] == "original"
    assert o_info["matches_event_original"] is True
    assert o_info["sha256"] == hashlib.sha256(fixture["original"]).hexdigest()
    assert Path(o_info["local_path"]).suffix == ".png"
    dl = server.wechat_attachment_download(SUBSCRIPTION_ID, "", fixture["image_ref"], "dl-orig")
    assert dl["state"] == "VERIFIED"
    assert dl["source_kind"] == "wechat_v2_image_dat"
    assert Path(dl["local_path"]).read_bytes() == fixture["original"]


def test_forwarded_local_rec_type6_file_downloads_and_reads_pages(
    forwarded_fixture: dict[str, Any], monkeypatch: pytest.MonkeyPatch,
) -> None:
    from datetime import datetime
    from wechat_docs_mcp.wechat_attachment_source import WechatAttachmentSourceResolver

    fixture = forwarded_fixture
    server = fixture["server"]
    monkeypatch.delenv("WECHAT_DOCS_MCP_FORWARDED_EXPORT_ROOT", raising=False)
    account_root = fixture["tmp_path"] / "wechat_account_file"
    owner_sha = fixture["resolver"].resolve(SUBSCRIPTION_ID, fixture["file_ref"])["owner_account_key_sha256"]
    username_md5 = hashlib.md5(ROUTE_USERNAME.encode("utf-8")).hexdigest()
    with sqlite3.connect(fixture["decrypted"] / "message" / "message_0.db") as conn:
        create_time = int(conn.execute(f"SELECT create_time FROM [{_message_table(ROUTE_USERNAME)}] WHERE local_id=33").fetchone()[0])
    month = datetime.fromtimestamp(create_time).strftime("%Y-%m")
    rec_id = "a904aa0fb68e1255"
    eb = b"\n\x10" + rec_id.encode("ascii") + b"\x1a\x010"
    doc = fixture["document"]
    _seed_local_rec_hardlink_db(
        fixture["decrypted"],
        username_md5,
        month,
        file_rows=[(_forwarded_test_digest(doc), 6, "sample.pdf", len(doc), eb)],
    )
    f_dir = account_root / "msg" / "attach" / username_md5 / month / "Rec" / rec_id / "F" / "0"
    f_dir.mkdir(parents=True, exist_ok=True)
    (f_dir / "sample.pdf").write_bytes(doc)
    resolver = WechatAttachmentSourceResolver(
        fixture["ledger"],
        fixture["resolver"].authorizer.binding_document,
        fixture["decrypted"],
        account_root,
        active_owner_account_key_sha256=owner_sha,
    )
    monkeypatch.setattr(server, "attachment_source_resolver", lambda _ledger: resolver)

    dl = server.wechat_attachment_download(SUBSCRIPTION_ID, "", fixture["file_ref"], "rec-pdf")
    assert dl["state"] == "VERIFIED"
    assert dl["source_kind"] == "wechat_local_file"
    assert Path(dl["local_path"]).read_bytes() == doc
    visual = server.wechat_read_attachments(
        SUBSCRIPTION_ID, [fixture["file_ref"]], pages={fixture["file_ref"]: [1]}, include_image_blocks=False,
    )
    assert Path(visual.structured_content["returned"][0]["rendered_path"]).is_file()


def test_single_anchor_reads_two_way_context_without_mutating_ledger(
    context_fixture: dict[str, Any],
) -> None:
    before_state = _ledger_state(context_fixture["ledger"])
    result = _full_slice(context_fixture)
    after_state = _ledger_state(context_fixture["ledger"])

    assert [item["local_id"] for item in result["messages"]] == list(range(1, 8))
    assert [item["direction"] for item in result["messages"][:3]] == [
        "inbound",
        "outbound",
        "inbound",
    ]
    assert result["messages"][1]["visible_text"] == "Tomorrow at four?"
    assert result["messages"][2]["visible_text"] == "应该可以"
    assert result["source_cutoff_local_id"] == 7
    assert result["read_only"] is True
    assert result["ledger_state_changed"] is False
    assert before_state == after_state


def test_event_anchor_must_have_been_delivered_to_the_subscription(
    context_fixture: dict[str, Any],
) -> None:
    with pytest.raises(LedgerError) as raised:
        context_fixture["reader"].read(
            SECOND_SUBSCRIPTION_ID,
            anchor_event_id=context_fixture["event_id"],
        )
    assert raised.value.code == "CONTEXT_ANCHOR_NOT_AUTHORIZED"


def test_filters_apply_to_anchor_and_range_uses_signed_message_refs(
    context_fixture: dict[str, Any],
) -> None:
    full = _full_slice(context_fixture)
    refs = {item["local_id"]: item["message_ref"] for item in full["messages"]}

    outbound_only = context_fixture["reader"].read(
        SUBSCRIPTION_ID,
        anchor_event_id=context_fixture["event_id"],
        before=2,
        after=1,
        include_directions=["outbound"],
    )
    assert [item["local_id"] for item in outbound_only["messages"]] == [2]

    attachments = context_fixture["reader"].read(
        SUBSCRIPTION_ID,
        start_anchor=refs[2],
        end_anchor=refs[6],
        include_kinds=["image", "sticker", "file"],
    )
    assert [item["kind"] for item in attachments["messages"]] == [
        "image",
        "sticker",
        "file",
    ]


def test_continuation_is_stable_tamper_resistant_and_budget_adjustable(
    context_fixture: dict[str, Any],
) -> None:
    reader = context_fixture["reader"]
    page = reader.read(
        SUBSCRIPTION_ID,
        anchor_event_id=context_fixture["event_id"],
        before=2,
        after=4,
        max_messages=2,
    )
    observed = [item["local_id"] for item in page["messages"]]
    cursor = page["continuation_cursor"]
    assert cursor

    tampered = cursor[:-1] + ("A" if cursor[-1] != "A" else "B")
    with pytest.raises(LedgerError) as raised:
        reader.read(
            SUBSCRIPTION_ID,
            anchor_event_id=context_fixture["event_id"],
            before=2,
            after=4,
            continuation_cursor=tampered,
        )
    assert raised.value.code == "TOKEN_INVALID"

    while cursor:
        page = reader.read(
            SUBSCRIPTION_ID,
            anchor_event_id=context_fixture["event_id"],
            before=2,
            after=4,
            max_messages=3,
            max_chars=100_000,
            continuation_cursor=cursor,
        )
        observed.extend(item["local_id"] for item in page["messages"])
        cursor = page["continuation_cursor"]
    assert observed == list(range(1, 8))


def test_small_context_slice_does_not_depend_on_total_route_history_size(
    context_fixture: dict[str, Any],
) -> None:
    message_db = context_fixture["decrypted"] / "message" / "message_0.db"
    table = _message_table(ROUTE_USERNAME)
    connection = sqlite3.connect(message_db)
    try:
        connection.executemany(
            f"""
            INSERT INTO [{table}] (
              local_id,server_id,local_type,sort_seq,real_sender_id,create_time,
              status,origin_source,source,message_content,
              WCDB_CT_message_content,WCDB_CT_source
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                (
                    local_id,
                    10_000_000 + local_id,
                    1,
                    local_id,
                    1,
                    1_700_100_000 + local_id,
                    3,
                    2,
                    "",
                    "later history",
                    0,
                    0,
                )
                for local_id in range(100, 20_101)
            ),
        )
        connection.commit()
    finally:
        connection.close()

    result = context_fixture["reader"].read(
        SUBSCRIPTION_ID,
        anchor_event_id=context_fixture["event_id"],
        before=2,
        after=0,
    )
    assert [item["local_id"] for item in result["messages"]] == [1, 2, 3]
    assert result["source_cutoff_local_id"] == 20_100


def test_context_capability_scope_account_and_same_title_are_fail_closed(
    context_fixture: dict[str, Any],
) -> None:
    full = _full_slice(context_fixture)
    message_ref = full["messages"][0]["message_ref"]

    with pytest.raises(LedgerError) as disabled:
        context_fixture["reader"].read(
            DISABLED_SUBSCRIPTION_ID,
            anchor_message_ref=message_ref,
        )
    assert disabled.value.code == "CONTEXT_CAPABILITY_DISABLED"

    for subscription_id in (SECOND_SUBSCRIPTION_ID, OTHER_SUBSCRIPTION_ID):
        with pytest.raises(LedgerError) as crossed:
            context_fixture["reader"].read(
                subscription_id,
                anchor_message_ref=message_ref,
            )
        assert crossed.value.code == "CONTEXT_TOKEN_SCOPE_MISMATCH"

    switched_account_reader = MessageContextReader(
        context_fixture["ledger"],
        _binding_document(),
        _bindings(),
        context_fixture["decrypted"],
        context_fixture["codec"],
        active_owner_account_key_sha256="0" * 64,
    )
    with pytest.raises(LedgerError) as switched:
        switched_account_reader.read(
            SUBSCRIPTION_ID,
            anchor_event_id=context_fixture["event_id"],
        )
    assert switched.value.code == "CONTEXT_OWNER_ACCOUNT_MISMATCH"

    unscoped_reader = MessageContextReader(
        context_fixture["ledger"],
        _binding_document(),
        _bindings(),
        context_fixture["decrypted"],
        context_fixture["codec"],
    )
    with pytest.raises(LedgerError) as unscoped:
        unscoped_reader.read(
            SUBSCRIPTION_ID,
            anchor_event_id=context_fixture["event_id"],
        )
    assert unscoped.value.code == "CONTEXT_ACTIVE_OWNER_NOT_CONFIGURED"


def test_context_read_requires_runtime_policy_ref(
    context_fixture: dict[str, Any],
) -> None:
    with context_fixture["ledger"]._transaction() as connection:
        connection.execute(
            "UPDATE subscriptions SET policy_ref=NULL WHERE subscription_id=?",
            (SUBSCRIPTION_ID,),
        )

    with pytest.raises(LedgerError) as missing_policy:
        context_fixture["reader"].read(
            SUBSCRIPTION_ID,
            anchor_event_id=context_fixture["event_id"],
        )

    assert missing_policy.value.code == "CONTEXT_POLICY_REF_REQUIRED"


def test_private_context_policy_revocation_is_immediate_for_reads_and_attctx(
    context_fixture: dict[str, Any],
) -> None:
    result = _full_slice(context_fixture)
    attachment_ref = next(
        item["attachment"]["attachment_ref"]
        for item in result["messages"]
        if item["kind"] == "image"
    )
    private_policy = next(
        item
        for item in context_fixture["binding_document"]["subscriptions"]
        if item["subscription_id"] == SUBSCRIPTION_ID
    )
    private_policy["context_read_capability"] = False

    with pytest.raises(LedgerError) as read_denied:
        context_fixture["reader"].read(
            SUBSCRIPTION_ID,
            anchor_event_id=context_fixture["event_id"],
        )
    assert read_denied.value.code == "CONTEXT_PRIVATE_POLICY_UNVERIFIED"

    with pytest.raises(LedgerError) as attachment_denied:
        context_fixture["resolver"].resolve(SUBSCRIPTION_ID, attachment_ref)
    assert attachment_denied.value.code == "CONTEXT_PRIVATE_POLICY_UNVERIFIED"


def test_invalid_kind_filter_is_rejected(context_fixture: dict[str, Any]) -> None:
    with pytest.raises(LedgerError) as invalid:
        context_fixture["reader"].read(
            SUBSCRIPTION_ID,
            anchor_event_id=context_fixture["event_id"],
            include_kinds=["typo-kind"],
        )
    assert invalid.value.code == "CONTEXT_KIND_FILTER_INVALID"


def test_long_text_continuation_does_not_drop_remaining_characters(
    context_fixture: dict[str, Any],
) -> None:
    message_db = context_fixture["decrypted"] / "message" / "message_0.db"
    connection = sqlite3.connect(message_db)
    try:
        connection.execute(
            f"UPDATE [{_message_table(ROUTE_USERNAME)}] SET message_content='abcdefghij' WHERE local_id=1"
        )
        connection.commit()
    finally:
        connection.close()

    cursor = ""
    fragments: list[str] = []
    while True:
        page = context_fixture["reader"].read(
            SUBSCRIPTION_ID,
            anchor_event_id=context_fixture["event_id"],
            before=2,
            after=0,
            max_chars=3,
            continuation_cursor=cursor,
        )
        for item in page["messages"]:
            if item["local_id"] == 1:
                fragments.append(item["visible_text"])
                assert item["text_fragment_end"] <= item["text_total_characters"]
        cursor = page["continuation_cursor"] or ""
        if not cursor or any(
            item["local_id"] > 1 for item in page["messages"]
        ):
            break
    assert "".join(fragments) == "abcdefghij"


def test_message_ref_keeps_its_original_source_cutoff(
    context_fixture: dict[str, Any],
) -> None:
    full = _full_slice(context_fixture)
    tail_ref = next(
        item["message_ref"] for item in full["messages"] if item["local_id"] == 7
    )
    message_db = context_fixture["decrypted"] / "message" / "message_0.db"
    table = _message_table(ROUTE_USERNAME)
    connection = sqlite3.connect(message_db)
    try:
        connection.execute(
            f"""
            INSERT INTO [{table}] (
              local_id,server_id,local_type,sort_seq,real_sender_id,create_time,
              status,origin_source,source,message_content,
              WCDB_CT_message_content,WCDB_CT_source
            ) VALUES(8,1008,1,8,1,1700000008,3,2,'','Later message',0,0)
            """
        )
        connection.commit()
    finally:
        connection.close()

    result = context_fixture["reader"].read(
        SUBSCRIPTION_ID,
        anchor_message_ref=tail_ref,
        before=0,
        after=1,
    )

    assert result["source_cutoff_local_id"] == 7
    assert [item["local_id"] for item in result["messages"]] == [7]


def test_message_ref_rejects_source_payload_drift(
    context_fixture: dict[str, Any],
) -> None:
    full = _full_slice(context_fixture)
    message_ref = next(
        item["message_ref"] for item in full["messages"] if item["local_id"] == 7
    )
    message_db = context_fixture["decrypted"] / "message" / "message_0.db"
    table = _message_table(ROUTE_USERNAME)
    connection = sqlite3.connect(message_db)
    try:
        connection.execute(
            f"UPDATE [{table}] SET message_content='changed source text' WHERE local_id=7"
        )
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(LedgerError) as drifted:
        context_fixture["reader"].read(
            SUBSCRIPTION_ID,
            anchor_message_ref=message_ref,
            before=0,
            after=0,
        )

    assert drifted.value.code == "CONTEXT_SOURCE_DRIFT"


def test_continuation_rejects_source_text_drift(
    context_fixture: dict[str, Any],
) -> None:
    message_db = context_fixture["decrypted"] / "message" / "message_0.db"
    table = _message_table(ROUTE_USERNAME)
    connection = sqlite3.connect(message_db)
    try:
        connection.execute(
            f"UPDATE [{table}] SET message_content='abcdefghij' WHERE local_id=1"
        )
        connection.commit()
    finally:
        connection.close()
    first = context_fixture["reader"].read(
        SUBSCRIPTION_ID,
        anchor_event_id=context_fixture["event_id"],
        before=2,
        after=0,
        max_chars=3,
    )

    connection = sqlite3.connect(message_db)
    try:
        connection.execute(
            f"UPDATE [{table}] SET message_content='abcXYZghij' WHERE local_id=1"
        )
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(LedgerError) as drifted:
        context_fixture["reader"].read(
            SUBSCRIPTION_ID,
            anchor_event_id=context_fixture["event_id"],
            before=2,
            after=0,
            max_chars=3,
            continuation_cursor=first["continuation_cursor"],
        )
    assert drifted.value.code == "CONTEXT_SOURCE_DRIFT"


def test_default_context_read_starts_with_a_small_source_window(
    context_fixture: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[int, int]] = []
    original = DbObserver.read_route_message_window

    def bounded_window(
        observer: DbObserver,
        binding: RouteBinding,
        anchor_local_id: int,
        *,
        maximum_local_id: int,
        rows_before: int,
        rows_after: int,
    ) -> list[Any]:
        calls.append((rows_before, rows_after))
        return original(
            observer,
            binding,
            anchor_local_id,
            maximum_local_id=maximum_local_id,
            rows_before=rows_before,
            rows_after=rows_after,
        )

    monkeypatch.setattr(DbObserver, "read_route_message_window", bounded_window)
    context_fixture["reader"].read(
        SUBSCRIPTION_ID,
        anchor_event_id=context_fixture["event_id"],
    )

    assert calls == [(32, 32)]


def test_undelivered_ledger_event_id_is_not_disclosed(
    context_fixture: dict[str, Any],
) -> None:
    observer = DbObserver(context_fixture["decrypted"], _bindings())
    outbound = observer.read_route_messages(
        _bindings()[0], minimum_local_id=2, maximum_local_id=2
    )[0]
    context_fixture["ledger"].ingest_event(
        ROUTE_ID,
        outbound.source_fingerprint,
        outbound.event_type,
        outbound.payload,
        outbound.occurred_at,
        outbound.sensitivity,
        deliver_to_subscriptions=False,
    )
    result = _full_slice(context_fixture)
    item = next(message for message in result["messages"] if message["local_id"] == 2)
    assert item["event_id"] is None


def test_historical_image_sticker_and_file_refs_are_distinct_and_scoped(
    context_fixture: dict[str, Any],
) -> None:
    full = _full_slice(context_fixture)
    attachment_items = [item for item in full["messages"] if item["attachment"]]
    assert [item["kind"] for item in attachment_items] == ["image", "sticker", "file"]
    refs = [item["attachment"]["attachment_ref"] for item in attachment_items]
    assert len(set(refs)) == 3
    assert all(ref.startswith("attctx_") for ref in refs)
    assert all(
        item["attachment"]["attachment_state"] == "reference_ready_not_materialized"
        for item in attachment_items
    )

    for item, ref in zip(attachment_items, refs):
        resolved = context_fixture["resolver"].resolve(SUBSCRIPTION_ID, ref)
        assert resolved["kind"] == item["kind"]
        assert resolved["event_id"] is None
        assert resolved["reference_kind"] == "context"
        assert resolved["observed_at"] is None

    with pytest.raises(LedgerError) as crossed:
        context_fixture["resolver"].resolve(SECOND_SUBSCRIPTION_ID, refs[0])
    assert crossed.value.code == "ATTCTX_SCOPE_MISMATCH"

    tampered = refs[0][:-1] + ("A" if refs[0][-1] != "A" else "B")
    with pytest.raises(LedgerError) as invalid:
        context_fixture["resolver"].resolve(SUBSCRIPTION_ID, tampered)
    assert invalid.value.code == "TOKEN_INVALID"

    context_fixture["clock"][0] += 24 * 60 * 60
    with pytest.raises(LedgerError) as expired:
        context_fixture["resolver"].resolve(SUBSCRIPTION_ID, refs[0])
    assert expired.value.code == "TOKEN_EXPIRED"


def test_attachment_source_drift_is_rejected(context_fixture: dict[str, Any]) -> None:
    full = _full_slice(context_fixture)
    image_ref = next(
        item["attachment"]["attachment_ref"]
        for item in full["messages"]
        if item["kind"] == "image"
    )
    message_db = context_fixture["decrypted"] / "message" / "message_0.db"
    connection = sqlite3.connect(message_db)
    try:
        connection.execute(
            f"UPDATE [{_message_table(ROUTE_USERNAME)}] SET local_type=47 WHERE local_id=4"
        )
        connection.commit()
    finally:
        connection.close()
    with pytest.raises(LedgerError) as drifted:
        context_fixture["resolver"].resolve(SUBSCRIPTION_ID, image_ref)
    assert drifted.value.code == "ATTCTX_SOURCE_DRIFT"


class WaitingMaterializer:
    def materialize(self, attachment: dict[str, Any], destination: Path) -> str:
        raise LedgerError("ATTACHMENT_IMAGE_INDEX_WAITING", "原件尚未由客户端物化")


def test_unavailable_historical_original_is_not_reported_as_success(
    context_fixture: dict[str, Any],
) -> None:
    full = _full_slice(context_fixture)
    image_ref = next(
        item["attachment"]["attachment_ref"]
        for item in full["messages"]
        if item["kind"] == "image"
    )
    registry = AttachmentRegistry(
        context_fixture["ledger"],
        context_fixture["tmp_path"] / "intake",
        context_fixture["tmp_path"] / "upload",
        context_fixture["resolver"],
    )
    with pytest.raises(LedgerError) as waiting:
        registry.ensure_downloaded(SUBSCRIPTION_ID, image_ref, WaitingMaterializer())
    assert waiting.value.code == "ATTACHMENT_IMAGE_INDEX_WAITING"

    connection = context_fixture["ledger"]._connect()
    try:
        transfer = connection.execute(
            "SELECT * FROM attachment_transfers WHERE attachment_ref=?",
            (image_ref,),
        ).fetchone()
    finally:
        connection.close()
    assert transfer is not None
    assert transfer["state"] == "FAILED"
    assert json.loads(transfer["result_json"])["error_code"] == "ATTACHMENT_IMAGE_INDEX_WAITING"
