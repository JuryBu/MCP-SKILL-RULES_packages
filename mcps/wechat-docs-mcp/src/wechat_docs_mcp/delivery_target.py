from typing import Literal


TargetHost = Literal["codex", "antigravity"]
DeliveryPolicy = Literal["next_model_boundary", "when_idle"]


def validate_delivery_target(target_host: str, delivery_policy: str) -> None:
    if target_host not in {"codex", "antigravity"}:
        raise ValueError("target_host must be codex or antigravity")
    if delivery_policy not in {"next_model_boundary", "when_idle"}:
        raise ValueError("delivery_policy must be next_model_boundary or when_idle")
    if target_host == "codex" and delivery_policy != "next_model_boundary":
        raise ValueError("The Codex wake transport only supports next_model_boundary")
