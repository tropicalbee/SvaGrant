"""Request and response shapes; requests forbid every backend-owned field."""

from datetime import datetime
from typing import Annotated
from uuid import UUID

from pydantic import BaseModel, ConfigDict, StringConstraints

from .records import GrantRecord

ServiceId = Annotated[
    str, StringConstraints(strict=True, pattern=r"^[a-z][a-z0-9-]{0,63}$")
]
Name = Annotated[str, StringConstraints(strict=True, pattern=r"^[a-z][a-z0-9_]{0,63}$")]


class DelegationRequest(BaseModel):
    """No timestamps, limits or policy version: the backend sets them."""

    model_config = ConfigDict(extra="forbid")
    workflow_id: UUID
    operation: Name
    purpose: Name


class GrantResponse(BaseModel):
    grant_id: UUID
    subject_ref: UUID
    agent_ref: UUID
    workflow_id: UUID
    service_id: str
    operation: str
    purpose: str
    policy_version: str
    max_executions: int
    status: str
    issued_at: datetime
    expires_at: datetime


class CitizenGrantResponse(GrantResponse):
    """The citizen's list and single read; the agent's view has neither field."""

    grant_type: str
    # A declined and re-invited person has two branches with one operation name.
    operation_ref: UUID | None


def citizen_grant_response(grant: GrantRecord, status: str) -> CitizenGrantResponse:
    return CitizenGrantResponse(
        **grant_response(grant, status).model_dump(),
        grant_type=grant.grant_type,
        operation_ref=grant.operation_ref,
    )


def grant_response(grant: GrantRecord, status: str) -> GrantResponse:
    return GrantResponse(
        grant_id=grant.id,
        subject_ref=grant.subject_ref,
        agent_ref=grant.agent_ref,
        workflow_id=grant.workflow_id,
        service_id=grant.service_id,
        operation=grant.operation,
        purpose=grant.purpose,
        policy_version=grant.policy_version,
        max_executions=grant.max_executions,
        status=status,
        issued_at=grant.issued_at,
        expires_at=grant.expires_at,
    )
