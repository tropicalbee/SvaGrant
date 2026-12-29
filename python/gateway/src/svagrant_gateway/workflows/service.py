"""Workflow creation and reads; the planned branch binds service and policy."""

from dataclasses import replace
from datetime import datetime
from uuid import UUID, uuid4

from svagrant_gateway.audit import EventType, References
from svagrant_gateway.auth import AgentPrincipal, CitizenPrincipal
from svagrant_gateway.auth.authorization import can_view_workflow, require_visible
from svagrant_gateway.delegation.context import Context, workflow_access
from svagrant_gateway.delegation.records import (
    OWNER_ROLE,
    WORKFLOW_DELEGATION,
    OperationRecord,
    WorkflowRecord,
)
from svagrant_gateway.delegation.repository import Transaction
from svagrant_gateway.delegation.rules import (
    displayed_operations,
    displayed_workflow_state,
    effective_grant_state,
    move,
)
from svagrant_gateway.execution.service import ExecutionContext
from svagrant_gateway.policy.models import LONG_WAIT
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.workflow import BRANCH_TERMINAL

from .schemas import (
    CitizenWorkflowResponse,
    InvitationSummary,
    WorkflowCreate,
    WorkflowResponse,
    workflow_response,
)


def cancel_workflow(
    ctx: ExecutionContext,
    principal: AgentPrincipal | CitizenPrincipal,
    workflow_id: UUID,
) -> UUID:
    """The workflow's agent or its owner; a participant gets the unknown-id answer."""
    with ctx.repository.transaction() as tx:
        workflow = tx.workflow(workflow_id, lock=True)
        if workflow is None:
            raise ApiError("NOT_FOUND")
        allowed = (
            workflow.agent_ref
            if isinstance(principal, AgentPrincipal)
            else workflow.owner_ref
        )
        if principal.ref != allowed:
            raise ApiError("NOT_FOUND")
        branches = tx.operations(workflow_id)
        if (
            workflow.state
            in {"COMPLETED", "PARTIALLY_COMPLETED", "FAILED", "EXPIRED", "CANCELLED"}
            or any(b.state in {"EXECUTING", "UNKNOWN", "COMPLETED"} for b in branches)
            or not any(b.state not in BRANCH_TERMINAL for b in branches)
        ):
            raise ApiError("CONFLICT")
        if any(
            grant.state in {"RESERVED", "CONSUMED"}
            for branch in branches
            if branch.state not in BRANCH_TERMINAL
            for grant in tx.grants(branch.id)
        ):
            raise ApiError("CONFLICT")
        for branch in branches:
            if branch.state in BRANCH_TERMINAL:
                continue
            branch = tx.operation(branch.id, lock=True)
            if branch is None:
                raise ApiError("CONFLICT")
            for grant in tx.grants(branch.id):
                if grant.state == "PROPOSED":
                    if not tx.set_grant_state(
                        grant.id, grant.state, move("grant", grant.state, "CANCELLED")
                    ):
                        raise ApiError("CONFLICT")
                elif grant.state == "ACTIVE":
                    if not tx.set_grant_state(
                        grant.id,
                        grant.state,
                        move("grant", grant.state, "REVOKED"),
                        ctx.now,
                    ):
                        raise ApiError("CONFLICT")
                    tx.audit(
                        EventType.GRANT_REVOKED,
                        References(
                            subject_ref=branch.subject_ref,
                            agent_ref=workflow.agent_ref,
                            workflow_id=workflow.id,
                            operation_ref=branch.id,
                            service_id=branch.service_id,
                            grant_id=grant.id,
                        ),
                    )
            for consent in tx.consents_for_operation(branch.id):
                consent = tx.consent(consent.id, lock=True)
                if consent is None:
                    raise ApiError("CONFLICT")
                if consent.state == "PENDING":
                    if not tx.set_consent_state(
                        consent.id,
                        consent.state,
                        move("consent", consent.state, "CANCELLED"),
                    ):
                        raise ApiError("CONFLICT")
            if not tx.set_operation_state(
                branch.id, branch.state, move("branch", branch.state, "CANCELLED")
            ):
                raise ApiError("CONFLICT")
        tx.set_workflow_state(
            workflow_id, move("workflow", workflow.state, "CANCELLED")
        )
        # Reads derive the parent from branches, including unchanged terminal ones.
        tx.audit(
            EventType.WORKFLOW_CANCELLED,
            References(
                subject_ref=workflow.owner_ref,
                agent_ref=workflow.agent_ref,
                workflow_id=workflow_id,
            ),
        )
    return workflow_id


def private_input_link(
    ctx: ExecutionContext, agent: AgentPrincipal, workflow_id: UUID, operation: str
) -> dict:
    with ctx.repository.transaction() as tx:
        workflow = tx.workflow(workflow_id)
        if workflow is None or workflow.agent_ref != agent.ref:
            raise ApiError("NOT_FOUND")
        branch = next(
            (b for b in tx.operations(workflow_id) if b.operation == operation), None
        )
        if branch is None:
            raise ApiError("NOT_FOUND")
        if tx.user_ended(branch.subject_ref, ctx.now):
            raise ApiError("GRANT_REQUIRED")
        service = ctx.registry.private(branch.service_id)
        if service.private_input_url is None:
            raise ApiError("NOT_FOUND")
        if (
            workflow.state != "ACTIVE"
            or workflow.expires_at <= ctx.now
            or not any(
                g.grant_type == "WORKFLOW_DELEGATION"
                and g.state == "ACTIVE"
                and g.expires_at > ctx.now
                and g.agent_ref == agent.ref
                and g.subject_ref == branch.subject_ref
                and g.policy_version == branch.policy_version
                and g.service_id == branch.service_id
                and g.operation == branch.operation
                for g in tx.grants(branch.id)
            )
        ):
            raise ApiError("GRANT_REQUIRED")
    return {
        "workflow_id": str(workflow_id),
        "operation": operation,
        "input_url": service.private_input_url,
    }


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
    expires_at = ctx.now + LONG_WAIT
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
        if not tx.user_exists(body.subject_ref) or tx.user_ended(
            body.subject_ref, ctx.now
        ):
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
        if isinstance(principal, CitizenPrincipal):
            return citizen_view(ctx, tx, principal, workflow, operations)
        view = workflow_view(ctx, principal, workflow, operations)
        # A restarted run waits for the request it already made.
        pending = {
            grant.operation_ref: grant.id
            for item in operations
            for grant in tx.open_grants(workflow.id, item.operation)
            if grant.agent_ref == principal.ref
            and effective_grant_state(grant, ctx.now) == "PROPOSED"
        }
    for item in view.operations:
        if item.operation_ref in pending:
            item.pending_grant_id = pending[item.operation_ref]
    return view


def approval_end(
    tx: Transaction, workflow: WorkflowRecord, item: OperationRecord
) -> datetime | None:
    """Until when an approval of this branch can still lead to the operation."""
    permission = next(
        (
            grant.expires_at
            for grant in tx.open_grants(workflow.id, item.operation)
            if grant.operation_ref == item.id
            and grant.grant_type == WORKFLOW_DELEGATION
            and grant.state == "ACTIVE"
        ),
        None,
    )
    receipt = tx.verified_end(item.id)
    if permission is None or receipt is None:
        return None
    return min(permission, receipt, workflow.expires_at)


def citizen_view(
    ctx: Context,
    tx: Transaction,
    citizen: CitizenPrincipal,
    workflow: WorkflowRecord,
    operations: list[OperationRecord],
) -> CitizenWorkflowResponse:
    """The owner also gets their desk ticket and the newest invitation's state.

    A branch whose approval can no longer work reads as EXPIRED; nothing is stored.
    """
    extra: dict[str, object] = {}
    shown = []
    for item in operations:
        if item.state == "AWAITING_OPERATION_APPROVAL":
            end = approval_end(tx, workflow, item)
            if end is not None and end <= ctx.now:
                item = replace(item, state=move("branch", item.state, "EXPIRED"))
            elif end is not None and item.subject_ref == citizen.ref:
                extra["answer_by"] = end
        shown.append(item)
    view = workflow_view(ctx, citizen, workflow, shown)
    if citizen.ref == workflow.owner_ref:
        own = [item.id for item in operations if item.subject_ref == citizen.ref]
        ticket = next(filter(None, tx.desk_tickets(own).values()), None)
        if ticket:
            extra["desk_ticket"] = ticket
        newest = max(
            tx.invitations_for(workflow.id),
            key=lambda item: (item.issued_at, item.id),
            default=None,
        )
        extra["invitation"] = newest and InvitationSummary(
            status=newest.status(ctx.now), expires_at=newest.expires_at
        )
    return CitizenWorkflowResponse(**view.model_dump(exclude_unset=True), **extra)


def citizen_workflows(
    ctx: Context,
    citizen: CitizenPrincipal,
    after: tuple[datetime, UUID] | None,
    limit: int,
) -> list[tuple[WorkflowRecord, list[OperationRecord]]]:
    """The repository query is the access rule: owned or taken part in."""
    with ctx.repository.transaction() as tx:
        workflows = tx.citizen_workflows(citizen.ref, after=after, limit=limit)
        operations = tx.operations_for([item.id for item in workflows])
    return [
        (workflow, [item for item in operations if item.workflow_id == workflow.id])
        for workflow in workflows
    ]


def workflow_view(
    ctx: Context,
    principal: AgentPrincipal | CitizenPrincipal,
    workflow: WorkflowRecord,
    operations: list[OperationRecord],
) -> WorkflowResponse:
    """What an already authorised principal is shown; shared by read and list."""
    state = displayed_workflow_state(workflow, operations, ctx.now)
    operations = displayed_operations(workflow, operations, ctx.now)
    if isinstance(principal, CitizenPrincipal) and principal.ref != workflow.owner_ref:
        own = [item for item in operations if item.subject_ref == principal.ref]
        return workflow_response(workflow, own, state, owner_view=False)
    return workflow_response(workflow, operations, state)
