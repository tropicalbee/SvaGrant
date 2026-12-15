"""Deterministic authorization gates over immutable configuration and plain views."""

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime
from types import MappingProxyType
from typing import TYPE_CHECKING

from .models import Policy

if TYPE_CHECKING:
    from svagrant_gateway.registry.models import PublicService


@dataclass(frozen=True)
class Decision:
    allowed: bool
    code: str | None
    policy_id: str | None
    policy_version: str | None


@dataclass(frozen=True)
class Binding:
    service_id: str
    operation: str
    workflow_id: str
    subject_ref: str
    policy_version: str
    expires_at: datetime


@dataclass(frozen=True)
class GrantView(Binding):
    status: str
    max_executions: int
    execution_count: int


@dataclass(frozen=True)
class ConsentView(Binding):
    status: str


@dataclass(frozen=True)
class ReceiptView(Binding):
    result: str
    # Execution rechecks the stored method and assurance before reserving a grant.
    verification_method: str = "sd_jwt_demo"
    assurance_level: str = "credential_demo"


@dataclass(frozen=True, init=False)
class PolicyEngine:
    _services: Mapping[str, "PublicService"]
    _policies: Mapping[tuple[str, str, str], Policy]

    def __init__(
        self,
        services: Iterable["PublicService"],
        policies: Mapping[tuple[str, str, str], Policy],
    ) -> None:
        object.__setattr__(
            self,
            "_services",
            MappingProxyType({service.service_id: service for service in services}),
        )
        object.__setattr__(self, "_policies", MappingProxyType(dict(policies)))

    def _policy(self, service_id: str, operation: str) -> Policy | None:
        service = self._services.get(service_id)
        if service is None or operation not in service.operations:
            return None
        return self._policies.get((service_id, operation, service.policy_version))

    def _decision(self, policy: Policy | None, code: str | None = None) -> Decision:
        return Decision(
            code is None,
            code,
            policy.policy_id if policy else None,
            policy.version if policy else None,
        )

    def _context(
        self, service_id: str, operation: str
    ) -> tuple[Policy | None, str | None]:
        policy = self._policy(service_id, operation)
        service = self._services.get(service_id)
        code = (
            "POLICY_DENIED"
            if policy is None or service is None or service.status != "ACTIVE"
            else None
        )
        return policy, code

    def check_disclosure(
        self,
        service_id: str,
        operation: str,
        requested_claims: Iterable[str],
        credential_type: str,
    ) -> Decision:
        policy, code = self._context(service_id, operation)
        if code or policy is None:
            return self._decision(policy, "POLICY_DENIED")
        claims = tuple(requested_claims)
        required = policy.credential_requirements
        if set(claims) != set(required.required_claims) or set(claims) & set(
            required.prohibited_claims
        ):
            return self._decision(policy, "CLAIM_NOT_ALLOWED")
        if credential_type != policy.credential_type:
            return self._decision(policy, "POLICY_DENIED")
        return self._decision(policy)

    def check_delegation_request(
        self, service_id: str, operation: str, subject_role: str
    ) -> Decision:
        policy, code = self._context(service_id, operation)
        if code or policy is None:
            return self._decision(policy, "POLICY_DENIED")
        if subject_role != policy.delegation.subject_role:
            return self._decision(policy, "SUBJECT_MISMATCH")
        return self._decision(policy)

    def check_execution(
        self,
        grant: GrantView | None,
        consent: ConsentView | None,
        receipt: ReceiptView | None,
        now: datetime,
    ) -> Decision:
        context = grant or consent or receipt
        policy, code = (
            self._context(context.service_id, context.operation)
            if context
            else (None, "POLICY_DENIED")
        )
        if grant is None:
            return self._decision(policy, "GRANT_REQUIRED")
        if code or policy is None:
            return self._decision(policy, "POLICY_DENIED")
        grant_decision = self.check_grant(grant, now)
        if not grant_decision.allowed:
            return grant_decision
        if consent is None or consent.status != "APPROVED":
            return self._decision(policy, "CONSENT_REQUIRED")
        if not self._unexpired(consent.expires_at, now):
            return self._decision(policy, "CONSENT_EXPIRED")
        if (
            receipt is None
            or receipt.result != "VERIFIED"
            or not self._unexpired(receipt.expires_at, now)
        ):
            return self._decision(policy, "POLICY_DENIED")
        for view in (consent, receipt):
            if view.subject_ref != grant.subject_ref:
                return self._decision(policy, "SUBJECT_MISMATCH")
            if (view.service_id, view.operation, view.workflow_id) != (
                grant.service_id,
                grant.operation,
                grant.workflow_id,
            ):
                return self._decision(policy, "POLICY_DENIED")
        if any(view.policy_version != policy.version for view in (consent, receipt)):
            return self._decision(policy, "POLICY_CHANGED")
        return self._decision(policy)

    def check_grant(self, grant: GrantView, now: datetime) -> Decision:
        """Grant-only gate: state, expiry, limit and current policy version."""
        policy, code = self._context(grant.service_id, grant.operation)
        if code or policy is None:
            return self._decision(policy, "POLICY_DENIED")
        if grant.status == "REVOKED":
            return self._decision(policy, "GRANT_REVOKED")
        if grant.status in {"CONSUMED", "RESERVED"}:
            return self._decision(policy, "GRANT_CONSUMED")
        if grant.status != "ACTIVE" or not self._unexpired(grant.expires_at, now):
            return self._decision(policy, "GRANT_REQUIRED")
        if (
            type(grant.max_executions) is not int
            or type(grant.execution_count) is not int
            or grant.max_executions <= 0
            or grant.execution_count < 0
            or grant.max_executions > policy.delegation.max_executions
        ):
            return self._decision(policy, "POLICY_DENIED")
        if grant.execution_count >= grant.max_executions:
            return self._decision(policy, "GRANT_CONSUMED")
        if grant.policy_version != policy.version:
            return self._decision(policy, "POLICY_CHANGED")
        return self._decision(policy)

    @staticmethod
    def _unexpired(expires_at: datetime, now: datetime) -> bool:
        return (
            expires_at.utcoffset() is not None
            and now.utcoffset() is not None
            and expires_at > now
        )
