"""Workflow request and response shapes."""

from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict

from svagrant_gateway.delegation.records import OperationRecord, WorkflowRecord
from svagrant_gateway.delegation.schemas import Name, ServiceId


class WorkflowCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    subject_ref: UUID
    service_id: ServiceId
    operation: Name


class OperationResponse(BaseModel):
    operation_ref: UUID
    service_id: str
    operation: str
    policy_version: str
    state: str


class WorkflowResponse(BaseModel):
    workflow_id: UUID
    subject_ref: UUID
    agent_ref: UUID
    state: str
    created_at: datetime
    expires_at: datetime
    operations: list[OperationResponse]


def workflow_response(
    workflow: WorkflowRecord, operations: list[OperationRecord], state: str
) -> WorkflowResponse:
    return WorkflowResponse(
        workflow_id=workflow.id,
        subject_ref=workflow.owner_ref,
        agent_ref=workflow.agent_ref,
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
