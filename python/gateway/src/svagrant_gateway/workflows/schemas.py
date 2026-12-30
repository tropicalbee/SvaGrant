"""Workflow request and response shapes."""

from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, StrictBool

from svagrant_gateway.delegation.records import OperationRecord, WorkflowRecord
from svagrant_gateway.delegation.schemas import Name, ServiceId


class WorkflowCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    subject_ref: UUID
    service_id: ServiceId
    operation: Name
    # Only for a practice copy: a workflow to show a refusal in.
    demonstration: StrictBool = False


class CancelBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


class InputLinkResponse(BaseModel):
    workflow_id: UUID
    operation: str
    input_url: str


class OperationResponse(BaseModel):
    operation_ref: UUID
    service_id: str
    operation: str
    policy_version: str
    state: str
    # For the agent only: its own request for this branch that waits for an answer.
    pending_grant_id: UUID | None = None
    # For the agent only: the booking of this branch that is not settled yet.
    pending_execution_id: UUID | None = None


class WorkflowResponse(BaseModel):
    workflow_id: UUID
    # Absent, not null, for a participant who is not the owner (PRIV-08).
    subject_ref: UUID | None = None
    agent_ref: UUID | None = None
    state: str
    created_at: datetime
    expires_at: datetime
    operations: list[OperationResponse]


class InvitationSummary(BaseModel):
    status: str
    expires_at: datetime


class CitizenWorkflowResponse(WorkflowResponse):
    """Set for the owner only, and left unset for anyone else (PRIV-08)."""

    desk_ticket: str | None = None
    # Present, and true, for a demonstration only.
    demonstration: bool | None = None
    # The caller's own branch: when an operation approval stops working.
    answer_by: datetime | None = None
    invitation: InvitationSummary | None = None


def workflow_response(
    workflow: WorkflowRecord,
    operations: list[OperationRecord],
    state: str,
    *,
    owner_view: bool = True,
) -> WorkflowResponse:
    """The owner and the agent see the whole workflow; any other participant sees only
    their own branches, and neither the owner's nor the agent's reference."""
    # Left unset, not set to None, so the list route can drop them and keep its own
    # null next_cursor.
    refs = (
        {"subject_ref": workflow.owner_ref, "agent_ref": workflow.agent_ref}
        if owner_view
        else {}
    )
    return WorkflowResponse(
        workflow_id=workflow.id,
        **refs,
        state=state,
        created_at=workflow.created_at,
        expires_at=workflow.expires_at,
        operations=[
            OperationResponse(
                operation_ref=item.id,
                service_id=item.service_id,
                operation=item.operation,
                policy_version=item.policy_version,
                state=item.state,
            )
            for item in operations
        ],
    )
