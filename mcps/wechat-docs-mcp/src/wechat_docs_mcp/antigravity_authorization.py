from __future__ import annotations

import hashlib
import hmac
import re
from datetime import datetime, timezone
from typing import Any

from .antigravity_bridge_client import AntigravityBridgeClient, BridgeError


class OwnerSourceError(ValueError):
    pass


def exact_utc_instant(value: str) -> tuple[datetime, int]:
    match = re.fullmatch(
        r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})",
        value,
    )
    if match is None:
        raise OwnerSourceError("Native authorization timestamps must have an explicit time zone")
    timestamp = datetime.fromisoformat(match[1] + match[3]).astimezone(timezone.utc)
    return timestamp, int((match[2] or "").ljust(9, "0"))


def antigravity_owner_phrase(
    draft: dict[str, Any], *, receiver_status: str | None = None
) -> str:
    identity = f'{draft["draft_id"]} {draft["content_sha256"]}'
    if receiver_status is None:
        return f"APPROVE_WECHAT_DOCS_DRAFT {identity}"
    if receiver_status not in {"receiver_visible_and_downloadable", "receiver_downloaded"}:
        raise OwnerSourceError("Unsupported attachment reception status")
    return f"CONFIRM_WECHAT_DOCS_ATTACHMENT {identity} {receiver_status}"


def verify_native_owner_reference(
    bridge: AntigravityBridgeClient,
    draft: dict[str, Any],
    reference: dict[str, Any],
    *,
    expected_conversation_id: str | None = None,
    receiver_status: str | None = None,
) -> dict[str, Any]:
    fields = ("conversation_id", "turn_id", "message_item_id", "authorized_at")
    if any(
        not isinstance(reference.get(key), str)
        or not reference[key] or reference[key] != reference[key].strip()
        for key in fields
    ) or reference.get("role") != "user":
        raise OwnerSourceError("Antigravity owner reference is incomplete")
    if expected_conversation_id is not None and reference["conversation_id"] != expected_conversation_id:
        raise OwnerSourceError("Owner reference does not belong to the draft subscription")
    try:
        requested_at = exact_utc_instant(reference["authorized_at"])
        if requested_at < exact_utc_instant(draft["created_at"]):
            raise OwnerSourceError("Owner input predates the immutable draft")
    except (TypeError, ValueError) as error:
        raise OwnerSourceError("Native authorization time is missing or predates the draft") from error
    request = {
        "conversation_id": reference["conversation_id"],
        "execution_id": reference["turn_id"],
        "client_message_id": reference["message_item_id"],
        "expected_authorized_at": reference["authorized_at"],
    }
    if "step_index" in reference:
        step = reference["step_index"]
        if type(step) is not int or step < 0:
            raise OwnerSourceError("Invalid Antigravity native input step index")
        request["step_index"] = step
    if "trajectory_id" in reference:
        trajectory = reference["trajectory_id"]
        if not isinstance(trajectory, str) or not trajectory.strip():
            raise OwnerSourceError("Invalid Antigravity trajectory reference")
        request["expected_trajectory_id"] = trajectory
    try:
        proof = bridge.call("verify_owner_input", **request)
    except BridgeError as error:
        raise OwnerSourceError("Native owner input could not be checked") from error
    if (
        proof.get("verified") is not True
        or proof.get("role") != "user"
        or proof.get("conversation_id") != reference["conversation_id"]
        or proof.get("execution_id") != reference["turn_id"]
        or proof.get("turn_id") != reference["turn_id"]
        or proof.get("client_message_id") != reference["message_item_id"]
        or proof.get("message_item_id") != reference["message_item_id"]
        or ("step_index" in request and proof.get("step_index") != request["step_index"])
        or ("trajectory_id" in reference and proof.get("step_trajectory_id") != reference["trajectory_id"])
    ):
        raise OwnerSourceError("Native user input identity could not be verified")
    try:
        if (
            exact_utc_instant(proof.get("created_at", "")) != requested_at
            or exact_utc_instant(proof.get("authorized_at", "")) != requested_at
        ):
            raise OwnerSourceError("Native user input timestamp mismatch")
    except (TypeError, ValueError) as error:
        raise OwnerSourceError("Native user input timestamp mismatch") from error
    body = proof.get("verified_text")
    digest = proof.get("text_sha256")
    if (
        proof.get("verified_text_truncated") is not False
        or not isinstance(body, str)
        or not isinstance(digest, str)
        or not re.fullmatch(r"[a-f0-9]{64}", digest)
        or not hmac.compare_digest(hashlib.sha256(body.encode("utf-8")).hexdigest(), digest)
        or body.strip() != antigravity_owner_phrase(draft, receiver_status=receiver_status)
    ):
        raise OwnerSourceError("Native owner input does not approve this exact draft and action")
    return {**{key: reference[key] for key in fields}, "role": "user", "host": "antigravity"}
