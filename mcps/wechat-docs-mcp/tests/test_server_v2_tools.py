from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from wechat_docs_mcp import server
from wechat_docs_mcp.ledger import EventLedger, LedgerError
from wechat_docs_mcp.route_verifier import RouteVerificationError
from wechat_docs_mcp.subscription_policy import SubscriptionPolicyError


OWNER_KEY = "synthetic-owner-key"
USERNAME = "synthetic-room@chatroom"


def configure_private_layer(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> EventLedger:
    data_root = tmp_path / "private"
    binding_file = data_root / "config" / "binding.json"
    intake_root = data_root / "intake"
    upload_root = data_root / "upload"
    binding_file.parent.mkdir(parents=True)
    intake_root.mkdir(parents=True)
    upload_root.mkdir(parents=True)
    binding_file.write_text(
        json.dumps(
            {
                "schemaVersion": 2,
                "ownerAccountKey": OWNER_KEY,
                "routes": [
                    {
                        "route_id": "route-synthetic",
                        "exact_title": "Synthetic Room",
                        "display_title": "Synthetic Room",
                        "chat_type": "group",
                        "username": USERNAME,
                        "state": "active",
                        "outbound": {
                            "enabled": True,
                            "text": True,
                            "file": True,
                            "image": True,
                        },
                    }
                ],
                "subscriptions": [
                    {
                        "subscription_id": "subscription-synthetic",
                        "route_id": "route-synthetic",
                        "conversation_id": "conversation-synthetic",
                        "generation": 1,
                        "state": "active",
                        "listen_capability": True,
                        "send_capability": True,
                        "context_read_capability": False,
                        "policy_ref": "private-test-policy",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(server, "DATA_ROOT", data_root)
    monkeypatch.setattr(server, "BINDING_FILE", binding_file)
    monkeypatch.setattr(server, "ATTACHMENT_INTAKE_ROOT", intake_root)
    monkeypatch.setattr(server, "ATTACHMENT_UPLOAD_ROOT", upload_root)
    event_ledger = EventLedger(data_root / "state" / "events.sqlite3")
    event_ledger.register_route(
        "route-synthetic",
        profile="human_group",
        identity={"chat_name": "Synthetic Room"},
        state="active",
        owner_account_key=OWNER_KEY,
        username=USERNAME,
        chat_type="group",
        display_title="Synthetic Room",
    )
    event_ledger.register_subscription(
        "route-synthetic",
        "conversation-synthetic",
        1,
        subscription_id="subscription-synthetic",
        send_capability=True,
        policy_ref="private-test-policy",
    )
    return event_ledger


def test_server_prepare_approve_and_status_use_subscription_policy(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    configure_private_layer(monkeypatch, tmp_path)
    payload = {"text": "SYNTHETIC_MARKER"}
    draft = server.outbound_prepare(
        "route-synthetic",
        "wechat_text",
        payload,
        subscription_id="subscription-synthetic",
    )
    reference = {
        "conversation_id": "conversation-owner",
        "turn_id": "turn-owner",
        "message_item_id": "item-owner",
        "role": "user",
        "authorized_at": (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(),
    }
    approved = server.outbound_approve(
        draft["draft_id"], payload, [reference], "dedupe-server-v2"
    )
    assert approved["state"] == "APPROVED"
    assert server.outbound_status(draft["draft_id"])["subscription_id"] == "subscription-synthetic"


def test_server_prepare_refuses_route_without_private_outbound_policy(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    configure_private_layer(monkeypatch, tmp_path)
    binding = json.loads(server.BINDING_FILE.read_text(encoding="utf-8"))
    binding["routes"][0]["outbound"]["enabled"] = False
    server.BINDING_FILE.write_text(json.dumps(binding), encoding="utf-8")
    with pytest.raises(RouteVerificationError) as raised:
        server.outbound_prepare(
            "route-synthetic",
            "wechat_text",
            {"text": "SYNTHETIC_MARKER"},
            subscription_id="subscription-synthetic",
        )
    assert raised.value.code == "UNVERIFIED"


def test_context_capability_enable_requires_matching_private_subscription_policy(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    event_ledger = configure_private_layer(monkeypatch, tmp_path)

    with pytest.raises(SubscriptionPolicyError) as forged:
        server.wechat_subscription_set_capabilities(
            "subscription-synthetic",
            1,
            listen_capability=True,
            send_capability=True,
            context_read_capability=True,
            policy_ref="forged-context-policy",
        )
    assert forged.value.code == "UNVERIFIED"
    assert event_ledger.get_subscription("subscription-synthetic")[
        "context_read_capability"
    ] == 0

    binding = json.loads(server.BINDING_FILE.read_text(encoding="utf-8"))
    binding["subscriptions"][0]["context_read_capability"] = True
    server.BINDING_FILE.write_text(json.dumps(binding), encoding="utf-8")

    enabled = server.wechat_subscription_set_capabilities(
        "subscription-synthetic",
        1,
        listen_capability=True,
        send_capability=True,
        context_read_capability=True,
        policy_ref="private-test-policy",
    )
    assert enabled["context_read_capability"] == 1

    with pytest.raises(SubscriptionPolicyError) as drift:
        server.wechat_subscription_set_capabilities(
            "subscription-synthetic",
            1,
            listen_capability=True,
            send_capability=True,
            context_read_capability=None,
            policy_ref="forged-context-policy",
        )
    assert drift.value.code == "UNVERIFIED"
    unchanged = event_ledger.get_subscription("subscription-synthetic")
    assert unchanged["context_read_capability"] == 1
    assert unchanged["policy_ref"] == "private-test-policy"

    binding["subscriptions"][0]["context_read_capability"] = False
    server.BINDING_FILE.write_text(json.dumps(binding), encoding="utf-8")
    disabled = server.wechat_subscription_set_capabilities(
        "subscription-synthetic",
        1,
        listen_capability=True,
        send_capability=True,
        context_read_capability=False,
        policy_ref="private-test-policy",
    )
    assert disabled["context_read_capability"] == 0


def test_revoked_history_policy_does_not_block_removing_listen_and_send(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    configure_private_layer(monkeypatch, tmp_path)
    binding = json.loads(server.BINDING_FILE.read_text(encoding="utf-8"))
    binding["subscriptions"][0]["context_read_capability"] = True
    server.BINDING_FILE.write_text(json.dumps(binding), encoding="utf-8")
    server.wechat_subscription_set_capabilities(
        "subscription-synthetic",
        1,
        listen_capability=True,
        send_capability=True,
        context_read_capability=True,
        policy_ref="private-test-policy",
    )
    binding["subscriptions"][0]["context_read_capability"] = False
    server.BINDING_FILE.write_text(json.dumps(binding), encoding="utf-8")

    reduced = server.wechat_subscription_set_capabilities(
        "subscription-synthetic", 1, listen_capability=False, send_capability=False
    )
    assert reduced["listen_capability"] == reduced["send_capability"] == 0
    assert reduced["context_read_capability"] == 1
    with pytest.raises(SubscriptionPolicyError) as denied_context:
        server.PrivateBindingSubscriptionPolicyVerifier(binding).verify_context(reduced)
    assert denied_context.value.code == "UNVERIFIED"
    with pytest.raises(SubscriptionPolicyError) as denied_restore:
        server.wechat_subscription_set_capabilities(
            "subscription-synthetic", 1, listen_capability=True, send_capability=False
        )
    assert denied_restore.value.code == "UNVERIFIED"


def test_context_capability_create_requires_private_first_stable_subscription(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    configure_private_layer(monkeypatch, tmp_path)

    with pytest.raises(LedgerError) as generated_id:
        server.wechat_subscription_create(
            "route-synthetic",
            "conversation-new",
            1,
            context_read_capability=True,
            policy_ref="private-context-policy",
        )
    assert generated_id.value.code == "CONTEXT_SUBSCRIPTION_ID_REQUIRED"

    binding = json.loads(server.BINDING_FILE.read_text(encoding="utf-8"))
    binding["subscriptions"].append(
        {
            "subscription_id": "subscription-context-new",
            "route_id": "route-synthetic",
            "conversation_id": "conversation-new",
            "generation": 1,
            "state": "active",
            "listen_capability": True,
            "send_capability": False,
            "context_read_capability": True,
            "policy_ref": "private-context-policy",
        }
    )
    server.BINDING_FILE.write_text(json.dumps(binding), encoding="utf-8")

    created = server.wechat_subscription_create(
        "route-synthetic",
        "conversation-new",
        1,
        subscription_id="subscription-context-new",
        context_read_capability=True,
        policy_ref="private-context-policy",
    )
    assert created["context_read_capability"] == 1


def _enable_local_context_policy(allowed_hosts: list[str]) -> None:
    binding = json.loads(server.BINDING_FILE.read_text(encoding="utf-8"))
    binding["routes"][0]["selfServeReadOnly"] = {
        "enabled": True,
        "audience": "local_mcp",
        "context_read_capability": True,
        "allowed_hosts": allowed_hosts,
        "policy_ref": "synthetic-shared-context",
    }
    server.BINDING_FILE.write_text(json.dumps(binding), encoding="utf-8")


@pytest.mark.parametrize("host", ["codex", "antigravity"])
def test_self_service_context_create_uses_current_baseline(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, host: str,
) -> None:
    event_ledger = configure_private_layer(monkeypatch, tmp_path)
    _enable_local_context_policy(["codex", "antigravity"])
    old_event = event_ledger.ingest_event(
        "route-synthetic", "old-synthetic-message", "text", {"visible_text": "old"},
    )

    created = server.wechat_subscription_create(
        "route-synthetic",
        "conversation-unlisted",
        1,
        target_host=host,
        context_read_capability=True,
    )

    assert created["context_read_capability"] == 1
    assert created["send_capability"] == 0
    assert created["target_host"] == host
    assert created["baseline_event_seq"] == old_event["event_seq"]
    assert server.wechat_events_list(subscription_id=created["subscription_id"]) == []
    assert server.wechat_wake_info(subscription_id=created["subscription_id"])["wake_id"] is None


def test_self_service_context_upgrade_keeps_pending_and_never_adds_send(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    event_ledger = configure_private_layer(monkeypatch, tmp_path)
    _enable_local_context_policy(["codex", "antigravity"])
    created = server.wechat_subscription_create(
        "route-synthetic", "conversation-existing", 1, target_host="antigravity",
    )
    subscription_id = created["subscription_id"]
    event_ledger.ingest_event(
        "route-synthetic", "pending-synthetic-message", "text", {"visible_text": "pending"},
    )
    pending_before = server.wechat_events_list(subscription_id=subscription_id)
    wake_before = server.wechat_wake_info(subscription_id=subscription_id)
    assert len(pending_before) == 1
    assert wake_before["wake_id"]

    upgraded = server.wechat_subscription_set_capabilities(
        subscription_id, 1, listen_capability=True, send_capability=False,
        context_read_capability=True,
    )

    assert upgraded["context_read_capability"] == 1
    assert upgraded["send_capability"] == 0
    assert upgraded["baseline_event_seq"] == created["baseline_event_seq"]
    assert upgraded["target_host"] == created["target_host"]
    assert server.wechat_events_list(subscription_id=subscription_id) == pending_before
    assert server.wechat_wake_info(subscription_id=subscription_id) == wake_before
    with pytest.raises(LedgerError) as send_denied:
        server.wechat_subscription_set_capabilities(
            subscription_id, 1, listen_capability=True, send_capability=True,
            context_read_capability=False, policy_ref="different-synthetic-policy",
        )
    assert send_denied.value.code == "SELF_SERVICE_READ_ONLY"


def test_self_service_context_respects_host_and_explicit_subscription_policy(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    configure_private_layer(monkeypatch, tmp_path)
    _enable_local_context_policy(["codex"])

    with pytest.raises(LedgerError) as host_denied:
        server.wechat_subscription_create(
            "route-synthetic", "conversation-unlisted", 1, target_host="antigravity",
            context_read_capability=True,
        )
    assert host_denied.value.code == "CONTEXT_SUBSCRIPTION_ID_REQUIRED"
    with pytest.raises(SubscriptionPolicyError) as explicit_denied:
        server.wechat_subscription_set_capabilities(
            "subscription-synthetic", 1, listen_capability=True, send_capability=False,
            context_read_capability=True,
        )
    assert explicit_denied.value.code == "UNVERIFIED"


def test_context_private_gate_does_not_expand_to_listen_send_disable_or_state_checks(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    event_ledger = configure_private_layer(monkeypatch, tmp_path)
    listen_only = server.wechat_subscription_create(
        "route-synthetic",
        "conversation-listen-only",
        1,
        subscription_id="subscription-listen-only",
        listen_capability=True,
        send_capability=False,
        context_read_capability=False,
    )
    assert listen_only["context_read_capability"] == 0

    preserved = server.wechat_subscription_set_capabilities(
        "subscription-listen-only",
        1,
        listen_capability=False,
        send_capability=False,
        context_read_capability=None,
    )
    assert preserved["listen_capability"] == 0
    assert preserved["context_read_capability"] == 0

    send_only = server.wechat_subscription_set_capabilities(
        "subscription-synthetic",
        1,
        listen_capability=True,
        send_capability=True,
        context_read_capability=False,
        policy_ref="private-test-policy",
    )
    assert send_only["send_capability"] == 1
    assert send_only["context_read_capability"] == 0

    with pytest.raises(LedgerError) as stale_generation:
        server.wechat_subscription_set_capabilities(
            "subscription-listen-only",
            2,
            listen_capability=True,
            send_capability=False,
            context_read_capability=False,
        )
    assert stale_generation.value.code == "SUBSCRIPTION_STATE_CONFLICT"

    event_ledger.set_subscription_state("subscription-listen-only", 1, "closed")
    with pytest.raises(LedgerError) as closed:
        server.wechat_subscription_set_capabilities(
            "subscription-listen-only",
            1,
            listen_capability=True,
            send_capability=False,
            context_read_capability=False,
        )
    assert closed.value.code == "SUBSCRIPTION_STATE_CONFLICT"


def test_legacy_binding_without_route_state_remains_listenable(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    binding_file = tmp_path / "binding.json"
    binding_file.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "ownerAccountKey": OWNER_KEY,
                "ownerSenderUsername": "synthetic-owner-sender",
                "routes": [
                    {
                        "route_id": "route-legacy",
                        "exact_title": "Synthetic Legacy",
                        "chat_type": "friend",
                        "username": "synthetic-contact-id",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(server, "BINDING_FILE", binding_file)
    bindings = server._load_bindings()
    assert len(bindings) == 1
    assert bindings[0].route_id == "route-legacy"
    assert bindings[0].owner_sender_username == "synthetic-owner-sender"


def test_route_owner_override_does_not_inherit_another_accounts_sender(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    binding_file = tmp_path / "binding.json"
    binding_file.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "ownerAccountKey": OWNER_KEY,
                "ownerSenderUsername": "synthetic-root-owner",
                "routes": [
                    {
                        "route_id": "route-other-owner",
                        "exact_title": "Synthetic Other Owner",
                        "chat_type": "friend",
                        "username": "synthetic-contact-id",
                        "ownerAccountKey": "b" * 64,
                    },
                    {
                        "route_id": "route-explicit-owner",
                        "exact_title": "Synthetic Explicit Owner",
                        "chat_type": "friend",
                        "username": "synthetic-contact-id-2",
                        "ownerAccountKey": "c" * 64,
                        "ownerSenderUsername": "synthetic-route-owner",
                    },
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(server, "BINDING_FILE", binding_file)

    bindings = server._load_bindings()

    assert bindings[0].owner_sender_username == ""
    assert bindings[1].owner_sender_username == "synthetic-route-owner"


def test_server_attachment_and_document_change_interfaces_are_non_sending(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    configure_private_layer(monkeypatch, tmp_path)
    upload = server.ATTACHMENT_UPLOAD_ROOT / "sample.txt"
    upload.write_text("safe", encoding="utf-8")
    transfer = server.wechat_attachment_upload_prepare(
        "subscription-synthetic",
        "route-synthetic",
        str(upload),
        "dedupe-upload-v2",
    )
    assert transfer["transfer"]["state"] == "PREPARED"
    assert transfer["draft"]["state"] == "PREPARED"
    assert transfer["transfer"]["sha256"]

    start = datetime(2026, 8, 10, 0, 0, tzinfo=timezone.utc)
    batch = server.tdocs_change_observe(
        "synthetic-document",
        "doc",
        "change-1",
        {"changed_blocks": 1},
        start.isoformat(),
    )
    assert server.tdocs_change_batches_ready(
        (start + timedelta(minutes=5)).isoformat()
    )[0]["batch_id"] == batch["batch_id"]
    assert server.tdocs_change_batch_mark_emitted(batch["batch_id"])["state"] == "EMITTED"
    capabilities = server.wechat_outbound_capabilities()
    assert capabilities["runtime_gate_mode"] == "private_file_dynamic_fail_closed"
    assert capabilities["configured_enabled"] is False
    assert capabilities["attachment_configured_enabled"] is False
    assert capabilities["active_execution_count"] == 0
    assert capabilities["visible_ui_backend_implemented"] is True
    assert capabilities["hidden_after_verified_navigation"] is True
    assert capabilities["attachment_input_mode"] == "file_picker"
    assert capabilities["attachment_preferred_input_mode"] == "cf_hdrop_strict_no_window"
    assert capabilities["attachment_cf_hdrop_candidate"] is True
    assert capabilities["attachment_cf_hdrop_enabled"] is False
    assert capabilities["file_picker_fallback_available"] is True
    assert capabilities["file_picker_fallback_disturbance"] == "low"
    assert capabilities["attachment_remote_confirmation_required"] is True
    assert capabilities["complex_clipboard_restore_verified"] is False
    assert capabilities["no_disturbance_metrics_implemented"] is True


def test_wechat_status_reports_attachment_only_gate(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    configure_private_layer(monkeypatch, tmp_path)
    context_key = tmp_path / "context-hmac.key"
    context_key.write_bytes(b"x" * 32)
    monkeypatch.setattr(server, "CONTEXT_TOKEN_KEY_FILE", context_key)
    monkeypatch.setattr(server, "outbound_runtime_enabled", lambda: False)
    monkeypatch.setattr(server, "attachment_outbound_runtime_enabled", lambda: True)

    status = server.wechat_status()

    assert status["outbound_enabled"] is True
    assert status["outbound_text_enabled"] is False
    assert status["attachment_outbound_enabled"] is True
    assert status["runtime_gate_mode"] == "private_file_dynamic_fail_closed"
    assert status["context_token_ready"] is True
    assert status["wake_message_visibility"] == server.WAKE_MESSAGE_VISIBILITY
    assert status["wake_reminder_cooldown_seconds"] == server.WAKE_REMINDER_COOLDOWN_SECONDS


def test_attachment_reader_defers_account_root_until_materialization(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    event_ledger = configure_private_layer(monkeypatch, tmp_path)
    calls: list[str] = []

    def unavailable(_ledger: EventLedger) -> object:
        calls.append("resolve")
        raise LedgerError("WECHAT_ACCOUNT_ROOT_NOT_READY", "synthetic")

    monkeypatch.setattr(server, "attachment_source_resolver", unavailable)
    reader = server.attachment_reader(event_ledger)

    assert calls == []
    with pytest.raises(LedgerError) as raised:
        reader.materializer.materialize({}, tmp_path / "never-created.partial")
    assert raised.value.code == "WECHAT_ACCOUNT_ROOT_NOT_READY"
    assert calls == ["resolve"]


def test_ordinary_attachment_lookup_does_not_load_unavailable_history_codec(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    event_ledger = configure_private_layer(monkeypatch, tmp_path)
    key = tmp_path / "unavailable-history-codec.key"
    key.touch()
    monkeypatch.setattr(server, "CONTEXT_TOKEN_KEY_FILE", key)
    calls: list[str] = []

    def unavailable() -> object:
        calls.append("history")
        raise LedgerError("KEY_NOT_READY", "synthetic")

    monkeypatch.setattr(server, "context_token_codec", unavailable)
    reader = server.attachment_reader(event_ledger)
    assert calls == []
    with pytest.raises(LedgerError) as ordinary:
        reader.registry.attachment_for_ref("subscription-synthetic", "att_not-registered")
    assert ordinary.value.code != "KEY_NOT_READY"
    assert calls == []
    with pytest.raises(LedgerError) as historical:
        reader.registry.attachment_for_ref("subscription-synthetic", "attctx_test")
    assert historical.value.code == "KEY_NOT_READY"
    assert calls == ["history"]


def test_message_context_tool_opens_existing_ledger_read_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sentinel = object()
    observed: list[bool] = []

    def fake_ledger(*, read_only: bool = False) -> object:
        observed.append(read_only)
        return sentinel

    class FakeReader:
        def read(self, subscription_id: str, **arguments: object) -> dict[str, object]:
            return {"subscription_id": subscription_id, "arguments": arguments}

    monkeypatch.setattr(server, "ledger", fake_ledger)
    monkeypatch.setattr(
        server,
        "message_context_reader",
        lambda event_ledger: FakeReader() if event_ledger is sentinel else None,
    )

    result = server.wechat_message_context_read(
        "subscription-synthetic",
        anchor_event_id="event-synthetic",
    )

    assert observed == [True]
    assert result["subscription_id"] == "subscription-synthetic"


def test_official_tool_level_error_does_not_verify_draft(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    configure_private_layer(monkeypatch, tmp_path)
    payload = {
        "provider": "tencent_docs_official_mcp",
        "tool": "synthetic_mutation",
        "arguments": {"value": "unchanged"},
    }
    event_ledger = server.ledger()
    draft = event_ledger.prepare_draft(
        "route-synthetic",
        "tdocs_official_call",
        payload,
        (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
    )
    reference = {
        "conversation_id": "conversation-owner",
        "turn_id": "turn-owner",
        "message_item_id": "item-owner",
        "role": "user",
        "authorized_at": (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(),
    }
    event_ledger.approve_draft(draft["draft_id"], payload, [reference], "dedupe-tool-error")

    class ToolErrorClient:
        async def tool_catalog(self) -> list[dict[str, object]]:
            return [{"name": "synthetic_mutation", "annotations": {"readOnlyHint": False}}]

        async def call_tool(self, name: str, arguments: dict[str, object]) -> dict[str, object]:
            return {"jsonrpc": "2.0", "result": {"isError": True, "content": []}}

    monkeypatch.setattr(server, "docs_client", lambda: ToolErrorClient())
    response = asyncio.run(
        server.tdocs_official_call(
            "synthetic_mutation",
            {"value": "unchanged"},
            draft["draft_id"],
            "dedupe-tool-error",
        )
    )
    assert response["result"]["isError"] is True
    status = event_ledger.get_draft(draft["draft_id"])
    assert status["state"] == "FAILED"
    assert status["result"]["tool_reported_error"] is True


def test_outbound_prepare_maps_image_capability_and_rejects_unknown_kind(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    configure_private_layer(monkeypatch, tmp_path)
    draft = server.outbound_prepare(
        "route-synthetic",
        "wechat_image",
        {"attachment_sha256": "a" * 64},
        subscription_id="subscription-synthetic",
    )
    assert draft["state"] == "PREPARED"
    with pytest.raises(ValueError, match="unsupported WeChat outbound kind"):
        server.outbound_prepare(
            "route-synthetic",
            "wechat_unknown",
            {"value": "x"},
            subscription_id="subscription-synthetic",
        )


def test_document_monitor_tools_are_registered() -> None:
    tools = asyncio.run(server.mcp.list_tools())
    names = {tool.name for tool in tools}
    assert {
        "tdocs_monitor_create",
        "tdocs_monitors_list",
        "tdocs_monitor_set_state",
        "tdocs_monitor_subscription_create",
        "tdocs_monitor_subscriptions_list",
        "tdocs_monitor_subscription_set_state",
        "tdocs_monitor_poll",
        "tdocs_monitor_pending_batches",
        "tdocs_monitor_wake_info",
        "tdocs_monitor_batches_ack",
        "tdocs_monitor_health",
        "tdocs_monitor_capabilities",
        "tdocs_monitor_poll_start",
        "tdocs_monitor_poll_stop",
    }.issubset(names)
    assert {
        "wechat_read_attachments",
        "wechat_read_image",
        "wechat_capture_visible_image_preview",
        "wechat_message_context_read",
        "wechat_text_send_execute",
    }.issubset(names)
    assert len(names) == 51
    schemas = {tool.name: tool.input_schema["properties"] for tool in tools}
    for named in (
        "wechat_read_attachments", "wechat_read_image", "wechat_capture_visible_image_preview",
    ):
        assert schemas[named]["include_image_blocks"]["default"] is True
    assert schemas["wechat_events_list"]["compact"]["default"] is False
    for named in ("wechat_subscription_create", "tdocs_monitor_subscription_create"):
        assert schemas[named]["target_host"]["default"] == "codex"
        assert schemas[named]["delivery_policy"]["default"] == "next_model_boundary"
    attachment_verify = next(tool for tool in tools if tool.name == "wechat_attachment_upload_verify")
    assert set(attachment_verify.input_schema["required"]) == {"draft_id", "remote_confirmation"}
