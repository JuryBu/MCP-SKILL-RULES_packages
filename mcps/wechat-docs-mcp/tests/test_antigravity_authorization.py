from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import pytest

from wechat_docs_mcp import ledger as ledger_module
from wechat_docs_mcp.antigravity_authorization import antigravity_owner_phrase, exact_utc_instant
from wechat_docs_mcp.ledger import EventLedger, LedgerError, canonical_json


CREATED = "2026-01-01T00:00:00+00:00"
NATIVE_CREATED = "2026-01-01T08:00:02.123456789+08:00"
REFERENCE = {
    "conversation_id": "agy-conversation",
    "turn_id": "owner-turn",
    "message_item_id": "owner-item",
    "role": "user",
    "authorized_at": NATIVE_CREATED,
    "step_index": 0,
}


class ProofBridge:
    def __init__(self, draft: dict[str, Any], *, status: str | None = None, **overrides: Any) -> None:
        text = antigravity_owner_phrase(draft, receiver_status=status)
        self.proof = {
            "verified": True, "role": "user", "conversation_id": "agy-conversation",
            "execution_id": "owner-turn", "turn_id": "owner-turn",
            "client_message_id": "owner-item", "message_item_id": "owner-item",
            "created_at": "2026-01-01T00:00:02.123456789Z",
            "authorized_at": "2026-01-01T00:00:02.123456789Z",
            "step_index": 0, "verified_text": text,
            "verified_text_truncated": False,
            "text_sha256": hashlib.sha256(text.encode()).hexdigest(),
            **overrides,
        }
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def call(self, op: str, **fields: Any) -> dict[str, Any]:
        self.calls.append((op, fields))
        return self.proof


def _prepared(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str = "wechat_text",
    payload: dict[str, Any] | None = None,
) -> tuple[EventLedger, dict[str, Any], dict[str, Any]]:
    monkeypatch.setattr(ledger_module, "utc_now", lambda: CREATED)
    ledger = EventLedger(tmp_path / "auth-test.sqlite3")
    ledger.register_route("safe-test-route", identity={}, state="active")
    subscription = ledger.register_subscription(
        "safe-test-route", "agy-conversation", 1,
        target_host="antigravity", send_capability=True, policy_ref="synthetic-policy",
    )
    contents = payload if payload is not None else {"text": "synthetic"}
    result = ledger.prepare_draft(
        "safe-test-route", kind, contents, "2099-01-01T00:00:00Z",
        subscription_id=subscription["subscription_id"],
    )
    return ledger, ledger.get_draft(result["draft_id"]), contents


def test_approval_preserves_exact_time_and_stores_no_original_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    ledger, draft, payload = _prepared(tmp_path, monkeypatch)
    bridge = ProofBridge(draft)
    result = ledger.approve_draft(
        draft["draft_id"], payload, [{**REFERENCE, "extra": "must not be stored"}], "test-dedupe",
        called_at="2026-01-01T00:00:03Z", owner_bridge=bridge,
    )
    assert result["state"] == "APPROVED"
    assert bridge.calls == [(
        "verify_owner_input",
        {
            "conversation_id": "agy-conversation", "client_message_id": "owner-item",
            "execution_id": "owner-turn", "expected_authorized_at": NATIVE_CREATED, "step_index": 0,
        },
    )]
    reference, = ledger.get_draft(draft["draft_id"])["owner_authorization_refs"]
    assert reference["host"] == "antigravity"
    assert "extra" not in reference
    assert "verified_text" not in reference
    assert exact_utc_instant(NATIVE_CREATED) == exact_utc_instant("2026-01-01T00:00:02.123456789Z")


@pytest.mark.parametrize(
    "overrides",
    [
        {"verified": False},
        {"role": "assistant"},
        {"conversation_id": "other"},
        {"turn_id": "other"},
        {"message_item_id": "other"},
        {"created_at": "2026-01-01T00:00:02.123456788Z"},
        {"verified_text_truncated": True},
        {"verified_text": "different action"},
        {"text_sha256": "0" * 64},
    ],
)
def test_wrong_or_unproven_owner_input_cannot_approve(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, overrides: dict[str, Any],
) -> None:
    ledger, draft, payload = _prepared(tmp_path, monkeypatch)
    bridge = ProofBridge(draft, **overrides)
    with pytest.raises(LedgerError) as failure:
        ledger.approve_draft(
            draft["draft_id"], payload, [REFERENCE], "test-dedupe",
            called_at="2026-01-01T00:00:03Z", owner_bridge=bridge,
        )
    assert failure.value.code == "OWNER_SOURCE_UNVERIFIED"
    assert ledger.get_draft(draft["draft_id"])["state"] == "PREPARED"


def test_explicit_codex_reference_cannot_skip_native_proof_on_aga_draft(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    ledger, draft, payload = _prepared(tmp_path, monkeypatch)
    bridge = ProofBridge(draft)
    with pytest.raises(LedgerError) as failure:
        ledger.approve_draft(
            draft["draft_id"], payload, [{**REFERENCE, "host": "codex"}], "test-dedupe",
            called_at="2026-01-01T00:00:03Z", owner_bridge=bridge,
        )
    assert failure.value.code == "OWNER_SOURCE_MISMATCH"
    assert bridge.calls == []


def test_attachment_confirmation_verifies_its_own_action_before_advancing_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = {
        "file_name": "synthetic.txt", "byte_count": 4, "sha256": "a" * 64, "content_md5": "b" * 32,
    }
    ledger, draft, _ = _prepared(tmp_path, monkeypatch, "wechat_file", payload)
    monkeypatch.setattr(ledger_module, "utc_now", lambda: "2026-01-01T00:00:09Z")
    environment = {
        "restore_skipped_user_interaction": False, "foreground_restored": True,
        "mouse_restored": True, "clipboard_semantics_restored": True,
    }
    with ledger._transaction() as connection:
        connection.execute(
            "UPDATE outbound_drafts SET state='UNKNOWN',result_json=? WHERE draft_id=?",
            (canonical_json({"restore_succeeded": True, "environment_observation": environment}), draft["draft_id"]),
        )
    observation = {
        "route_id": "safe-test-route", "local_id": 2, "baseline_local_id": 1, "server_id": "test-server",
        "observed_at": "2026-01-01T00:00:01Z", "source_kind": "wechat_message_database",
        "remote_confirmation": {
            **payload, "draft_id": draft["draft_id"], "route_id": "safe-test-route",
            "status": "receiver_downloaded", "owner_confirmation_ref": REFERENCE,
        },
    }
    with pytest.raises(LedgerError) as bad_action:
        ledger.verify_attachment_draft(draft["draft_id"], observation, owner_bridge=ProofBridge(draft))
    assert bad_action.value.code == "OWNER_SOURCE_UNVERIFIED"
    assert ledger.get_draft(draft["draft_id"])["state"] == "UNKNOWN"
    proof = ProofBridge(draft, status="receiver_downloaded")
    assert ledger.verify_attachment_draft(draft["draft_id"], observation, owner_bridge=proof)["state"] == "VERIFIED"
    assert proof.calls[0][0] == "verify_owner_input"
