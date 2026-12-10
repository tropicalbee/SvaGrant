"""Workflow creation and reads; the planned branch binds service and policy."""

from datetime import datetime, timedelta
from uuid import UUID, uuid4

from svagrant_gateway.audit import EventType, References
from svagrant_gateway.auth import AgentPrincipal, CitizenPrincipal
from svagrant_gateway.auth.authorization import can_view_workflow, require_visible
from svagrant_gateway.delegation.context import Context, workflow_access
from svagrant_gateway.delegation.records import (
    OWNER_ROLE,
    OperationRecord,
    WorkflowRecord,
)
from svagrant_gateway.delegation.rules import displayed_workflow_state
from svagrant_gateway.registry.errors import ApiError

from .schemas import WorkflowCreate, WorkflowResponse, workflow_response


def planned_operation(
    *,
    workflow_id: UUID,
    role: str,
    subject_ref: UUID,
    service_id: str,
    operation: str,
    policy_version: str,
    expires_at: datetime,
) -> OperationRecord:
    """One planned branch with a fresh participant; shared by workflow creation and
    invitation acceptance so both bind the policy version the same way."""
    return OperationRecord(
        id=uuid4(),
        workflow_id=workflow_id,
        participant_id=uuid4(),
        participant_role=role,
        subject_ref=subject_ref,
        service_id=service_id,
        operation=operation,
        policy_version=policy_version,
        state="ACTIVE",
        expires_at=expires_at,
    )


def create_workflow(ctx: Context, agent: AgentPrincipal, body: WorkflowCreate) -> UUID:
    try:
        service = ctx.registry.public(body.service_id)
    except KeyError:
        raise ApiError("NOT_FOUND") from None
    if body.operation not in service.operations:
        raise ApiError("NOT_FOUND")
    policy = ctx.policies[(body.service_id, body.operation, service.policy_version)]
    expires_at = ctx.now + timedelta(seconds=policy.delegation.ttl_seconds)
    workflow = WorkflowRecord(
        uuid4(), body.subject_ref, agent.ref, "DRAFT", ctx.now, expires_at
    )
    planned = planned_operation(
        workflow_id=workflow.id,
        role=OWNER_ROLE,
        subject_ref=body.subject_ref,
        service_id=body.service_id,
        operation=body.operation,
        policy_version=policy.version,
        expires_at=expires_at,
    )
    with ctx.repository.transaction() as tx:
        if not tx.user_exists(body.subject_ref):
            raise ApiError("NOT_FOUND")
        tx.add_workflow(workflow, planned)
        tx.audit(
            EventType.WORKFLOW_CREATED,
            References(
                subject_ref=body.subject_ref,
                agent_ref=agent.ref,
                workflow_id=workflow.id,
                operation_ref=planned.id,
                service_id=planned.service_id,
            ),
        )
    return workflow.id


def read_workflow(
    ctx: Context, principal: AgentPrincipal | CitizenPrincipal, workflow_id: UUID
) -> WorkflowResponse:
    with ctx.repository.transaction() as tx:
        workflow = tx.workflow(workflow_id)
        if workflow is None:
            raise ApiError("NOT_FOUND")
        require_visible(can_view_workflow(principal, workflow_access(tx, workflow)))
        operations = tx.operations(workflow.id)
    state = displayed_workflow_state(workflow, operations, ctx.now)
    if isinstance(principal, CitizenPrincipal) and principal.ref != workflow.owner_ref:
        own = [item for item in operations if item.subject_ref == principal.ref]
        return workflow_response(workflow, own, state, owner_view=False)
    return workflow_response(workflow, operations, state)
