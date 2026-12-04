"""Object-level checks; callers pass row data, never client-supplied ownership."""

from collections.abc import Collection
from dataclasses import dataclass
from uuid import UUID

from svagrant_gateway.registry.errors import ApiError

from .principals import AgentPrincipal, CitizenPrincipal, Principal


@dataclass(frozen=True)
class WorkflowAccess:
    owner_ref: UUID
    agent_ref: UUID
    participant_refs: Collection[UUID]


@dataclass(frozen=True)
class ConsentAccess:
    subject_ref: UUID


def can_view_workflow(principal: Principal, workflow_row: WorkflowAccess) -> bool:
    if isinstance(principal, CitizenPrincipal):
        return (
            principal.ref == workflow_row.owner_ref
            or principal.ref in workflow_row.participant_refs
        )
    if isinstance(principal, AgentPrincipal):
        return principal.ref == workflow_row.agent_ref
    return False


def can_view_consent_history(principal: Principal, consent_row: ConsentAccess) -> bool:
    return (
        isinstance(principal, CitizenPrincipal)
        and principal.ref == consent_row.subject_ref
    )


def can_view_consent(principal: Principal, consent_row: ConsentAccess) -> bool:
    return can_view_consent_history(principal, consent_row)


def can_agent_view_consent_request(
    principal: Principal, workflow_row: WorkflowAccess
) -> bool:
    return (
        isinstance(principal, AgentPrincipal)
        and principal.ref == workflow_row.agent_ref
    )


def require_visible(allowed: bool) -> None:
    if not allowed:
        raise ApiError("NOT_FOUND")
