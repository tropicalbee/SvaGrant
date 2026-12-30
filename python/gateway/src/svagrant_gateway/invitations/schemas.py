"""Invitation request and response shapes; requests forbid every backend-owned field."""

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from svagrant_gateway.delegation.records import InvitationRecord
from svagrant_gateway.delegation.schemas import Name, ServiceId


class InvitationCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    service_id: ServiceId
    operation: Name


class InvitationResponse(BaseModel):
    """What the agent sees. There is no token field: the agent never gets one."""

    invitation_id: UUID
    status: str
    expires_at: datetime


class CitizenInvitation(BaseModel):
    """One row of the citizen's list: no token, hash, appointment reference or any
    reference to the other person."""

    invitation_id: UUID
    workflow_id: UUID
    service_id: str
    operation: str
    status: str
    role: Literal["INVITER", "INVITEE"]
    issued_at: datetime
    expires_at: datetime


class DecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision: Literal["APPROVED", "REJECTED"]


class DecisionResponse(BaseModel):
    """The token appears here once, on approval, and nowhere else."""

    invitation_id: UUID
    status: str
    expires_at: datetime
    token: str | None = None


class AcceptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    token: str = Field(max_length=64)


class AcceptResponse(BaseModel):
    workflow_id: UUID
    operation_ref: UUID


def invitation_response(
    invitation: InvitationRecord, status: str
) -> InvitationResponse:
    return InvitationResponse(
        invitation_id=invitation.id, status=status, expires_at=invitation.expires_at
    )
