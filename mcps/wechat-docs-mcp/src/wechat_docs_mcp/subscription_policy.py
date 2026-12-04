from __future__ import annotations

import hmac
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import Any

from .route_verifier import PrivateBindingRouteVerifier, RouteVerificationError


_SELF_SERVICE_CONTEXT_PREFIX = "self-serve-context:"


def is_self_service_context_ref(value: object) -> bool:
    return isinstance(value, str) and value.startswith(_SELF_SERVICE_CONTEXT_PREFIX)


class SubscriptionPolicyStatus(StrEnum):
    VERIFIED = "VERIFIED"
    NOT_FOUND = "NOT_FOUND"
    AMBIGUOUS = "AMBIGUOUS"
    UNVERIFIED = "UNVERIFIED"


class SubscriptionPolicyError(RuntimeError):
    def __init__(self, status: SubscriptionPolicyStatus, reason: str) -> None:
        super().__init__(reason)
        self.code = status.value
        self.status = status


@dataclass(frozen=True)
class VerifiedSubscriptionPolicy:
    subscription_id: str
    route_id: str
    conversation_id: str
    generation: int
    policy_ref: str
    target_host: str = "codex"


class PrivateBindingSubscriptionPolicyVerifier:
    def __init__(self, binding: Mapping[str, Any]) -> None:
        self._binding = binding

    def verify_context(
        self,
        subscription: Mapping[str, Any],
        ledger_route: Mapping[str, Any] | None = None,
    ) -> VerifiedSubscriptionPolicy:
        policy_ref = subscription.get("policy_ref")
        if is_self_service_context_ref(policy_ref):
            reference = self.self_service_context_ref(subscription, ledger_route)
            if reference is None or reference != policy_ref:
                raise SubscriptionPolicyError(
                    SubscriptionPolicyStatus.UNVERIFIED,
                    "route 自助历史读取未启用，或其策略已撤销或变更",
                )
            return VerifiedSubscriptionPolicy(
                subscription_id=self._required_exact_string(subscription, "subscription_id"),
                route_id=self._required_exact_string(subscription, "route_id"),
                conversation_id=self._required_exact_string(subscription, "conversation_id"),
                generation=subscription["generation"],
                policy_ref=reference,
                target_host=self._target_host(subscription),
            )
        return self._verify(subscription, "context_read_capability")

    def verify_send(self, subscription: Mapping[str, Any]) -> VerifiedSubscriptionPolicy:
        if is_self_service_context_ref(subscription.get("policy_ref")):
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.UNVERIFIED,
                "自助历史读取策略不授予发送权限",
            )
        return self._verify(subscription, "send_capability")

    def self_service_context_ref(
        self,
        subscription: Mapping[str, Any],
        ledger_route: Mapping[str, Any] | None,
    ) -> str | None:
        if self._binding.get("schemaVersion") != 2 or ledger_route is None:
            return None
        route_id = self._required_exact_string(subscription, "route_id")
        conversation_id = self._required_exact_string(subscription, "conversation_id")
        target_host = self._target_host(subscription)
        routes = self._binding.get("routes")
        if not isinstance(routes, list):
            return None
        matching_routes = [
            entry
            for entry in routes
            if isinstance(entry, Mapping) and entry.get("route_id") == route_id
        ]
        if len(matching_routes) != 1:
            return None
        configured = matching_routes[0].get("selfServeReadOnly")
        if (
            not isinstance(configured, Mapping)
            or configured.get("enabled") is not True
            or configured.get("context_read_capability") is not True
            or configured.get("audience") != "local_mcp"
        ):
            return None
        allowed_hosts = configured.get("allowed_hosts")
        if (
            not isinstance(allowed_hosts, list)
            or not all(host in ("codex", "antigravity") for host in allowed_hosts)
            or len(allowed_hosts) != len(set(allowed_hosts))
            or target_host not in allowed_hosts
        ):
            return None
        generation = subscription.get("generation")
        send_capability = subscription.get("send_capability")
        if (
            type(generation) is not int
            or generation < 1
            or subscription.get("state") != "active"
            or not (send_capability is False or (type(send_capability) is int and send_capability == 0))
        ):
            return None
        private_subscriptions = self._binding.get("subscriptions", [])
        if not isinstance(private_subscriptions, list) or not all(
            isinstance(entry, Mapping) for entry in private_subscriptions
        ):
            return None
        if any(
            (
                subscription.get("subscription_id")
                and entry.get("subscription_id") == subscription["subscription_id"]
            )
            or (entry.get("route_id") == route_id and entry.get("conversation_id") == conversation_id)
            for entry in private_subscriptions
        ):
            return None
        try:
            PrivateBindingRouteVerifier(self._binding).verify_identity(route_id, ledger_route)
        except RouteVerificationError:
            return None
        ref = self._required_exact_string(configured, "policy_ref")
        if is_self_service_context_ref(ref):
            return None
        return _SELF_SERVICE_CONTEXT_PREFIX + ref

    def _verify(self, subscription: Mapping[str, Any], capability: str) -> VerifiedSubscriptionPolicy:
        if self._binding.get("schemaVersion") not in {1, 2}:
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.UNVERIFIED,
                "private binding schemaVersion 不受支持",
            )
        subscription_id = self._required_exact_string(subscription, "subscription_id")
        route_id = self._required_exact_string(subscription, "route_id")
        conversation_id = self._required_exact_string(subscription, "conversation_id")
        policy_ref = self._required_exact_string(subscription, "policy_ref")
        target_host = self._target_host(subscription)
        try:
            generation = int(subscription.get("generation"))
        except (TypeError, ValueError) as error:
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.UNVERIFIED,
                "subscription generation 无效",
            ) from error
        if generation < 1:
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.UNVERIFIED,
                "subscription 私有策略身份或 policy_ref 不完整",
            )

        candidates = [
            candidate
            for candidate in self._subscriptions()
            if self._candidate_subscription_id_matches(candidate, subscription_id)
        ]
        if not candidates:
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.NOT_FOUND,
                "subscription 不在 private binding allowlist 中",
            )
        if len(candidates) != 1:
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.AMBIGUOUS,
                "private binding 中存在重复的 subscription_id",
            )

        candidate = candidates[0]
        if candidate.get("state") != "active" or candidate.get(capability) is not True:
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.UNVERIFIED,
                f"private subscription 未同时启用 active 和 {capability}",
            )
        try:
            configured_generation = int(candidate.get("generation"))
        except (TypeError, ValueError) as error:
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.UNVERIFIED,
                "private subscription generation 无效",
            ) from error
        try:
            configured_route_id = self._required_exact_string(candidate, "route_id")
            configured_conversation_id = self._required_exact_string(
                candidate,
                "conversation_id",
            )
            configured_policy_ref = self._required_exact_string(candidate, "policy_ref")
        except SubscriptionPolicyError as error:
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.UNVERIFIED,
                f"private subscription 字段无效：{error}",
            ) from error
        checks = (
            hmac.compare_digest(configured_route_id, route_id),
            hmac.compare_digest(configured_conversation_id, conversation_id),
            configured_generation == generation,
            hmac.compare_digest(configured_policy_ref, policy_ref),
            self._target_host(candidate) == target_host,
        )
        if not all(checks):
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.UNVERIFIED,
                "private subscription 的 route/conversation/generation/policy_ref/target_host 与账本不一致",
            )
        return VerifiedSubscriptionPolicy(
            subscription_id=subscription_id,
            route_id=route_id,
            conversation_id=conversation_id,
            generation=generation,
            policy_ref=policy_ref,
            target_host=target_host,
        )

    def _subscriptions(self) -> list[Mapping[str, Any]]:
        subscriptions = self._binding.get("subscriptions")
        if not isinstance(subscriptions, Sequence) or isinstance(
            subscriptions,
            (str, bytes, bytearray),
        ):
            return []
        return [item for item in subscriptions if isinstance(item, Mapping)]

    @staticmethod
    def _candidate_subscription_id_matches(
        candidate: Mapping[str, Any],
        subscription_id: str,
    ) -> bool:
        configured = candidate.get("subscription_id")
        return (
            isinstance(configured, str)
            and bool(configured)
            and configured == configured.strip()
            and hmac.compare_digest(configured, subscription_id)
        )

    @staticmethod
    def _target_host(value: Mapping[str, Any]) -> str:
        host = value.get("target_host", "codex")
        if not isinstance(host, str) or host not in ("codex", "antigravity"):
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.UNVERIFIED,
                "subscription target_host 无效",
            )
        return host

    @staticmethod
    def _required_exact_string(value: Mapping[str, Any], field: str) -> str:
        raw = value.get(field)
        if not isinstance(raw, str) or not raw or raw != raw.strip():
            raise SubscriptionPolicyError(
                SubscriptionPolicyStatus.UNVERIFIED,
                f"{field} 必须是无首尾空白的非空字符串",
            )
        return raw
