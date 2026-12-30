"""Cancelling a booked visit: the person alone, on their own booking.

It lives with the invitations because it ends them and the pass they led to.
"""

from dataclasses import replace
from uuid import UUID

from svagrant_gateway.audit import EventType, References
from svagrant_gateway.auth import CitizenPrincipal
from svagrant_gateway.delegation.records import (
    INVITED_ROLE,
    OWNER_ROLE,
    OperationRecord,
    WorkflowRecord,
)
from svagrant_gateway.execution.records import ExecutionRecord
from svagrant_gateway.execution.repository import ExecutionTransaction
from svagrant_gateway.execution.service import ExecutionContext
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.workflow import BRANCH_TERMINAL
from svagrant_gateway.workflows.service import end_branch

from .client import LinkClient, LinkError, VisitPassed
from .service import LIVE_STATUSES


def owner_booking(
    tx: ExecutionTransaction, workflow: WorkflowRecord
) -> tuple[OperationRecord, ExecutionRecord]:
    """The owner's own succeeded booking, or CONFLICT when there is none."""
    for branch in tx.operations(workflow.id):
        if (
            branch.participant_role == OWNER_ROLE
            and branch.subject_ref == workflow.owner_ref
        ):
            for grant in tx.grants(branch.id):
                for execution in tx.executions(grant.id):
                    if execution.state == "SUCCEEDED":
                        return branch, execution
    raise ApiError("CONFLICT")


def cancel_visit(
    ctx: ExecutionContext,
    links: LinkClient,
    citizen: CitizenPrincipal,
    workflow_id: UUID,
) -> None:
    """The owner's own act: the hospital first, then the pass, then this record.

    So a recorded cancel means that everything has ended, and until then the person
    still sees a booked visit. Every step can be repeated, so the same call finishes
    what an earlier one left. The hospital is first: a passed visit costs no pass.
    """
    with ctx.repository.transaction() as tx:
        workflow = tx.workflow(workflow_id)
        if workflow is None or workflow.owner_ref != citizen.ref:
            raise ApiError("NOT_FOUND")
        branch, _ = owner_booking(tx, workflow)
        hospital = ctx.registry.private(branch.service_id)
    try:
        links.cancel_visit(hospital, workflow_id)
    except VisitPassed:
        raise ApiError("CONFLICT") from None
    except LinkError:
        raise ApiError("INTERNAL_ERROR") from None
    # Whoever a pass could come from, also when nobody was ever invited. The revoke
    # is for good, so no pass can be issued between it and the record.
    passes = {
        key[0]
        for key, policy in ctx.policies.items()
        if policy.delegation.subject_role == INVITED_ROLE
    }
    try:
        for service_id in sorted(passes):
            links.revoke(ctx.registry.private(service_id), workflow_id)
    except LinkError:
        raise ApiError("INTERNAL_ERROR") from None
    _record_cancel(ctx, workflow_id)


def _record_cancel(ctx: ExecutionContext, workflow_id: UUID) -> None:
    with ctx.repository.transaction() as tx:
        # Invitations before the workflow, the order accepting and approving lock in.
        invitations = tx.lock_invitations(workflow_id)
        workflow = tx.workflow(workflow_id, lock=True)
        if workflow is None:
            raise ApiError("NOT_FOUND")
        branch, execution = owner_booking(tx, workflow)
        for invitation in invitations:
            if invitation.status(ctx.now) in LIVE_STATUSES:
                tx.save_invitation(replace(invitation, revoked_at=ctx.now))
        for item in tx.operations(workflow_id):
            # A pass on its way stays: the attendant decides it.
            if item.participant_role == INVITED_ROLE and item.state not in (
                BRANCH_TERMINAL | {"EXECUTING", "UNKNOWN"}
            ):
                end_branch(ctx, tx, workflow, item.id)
        if tx.cancel_execution(execution.id, ctx.now):
            tx.audit(
                EventType.VISIT_CANCELLED,
                References(
                    subject_ref=workflow.owner_ref,
                    workflow_id=workflow_id,
                    operation_ref=branch.id,
                    service_id=branch.service_id,
                    execution_id=execution.id,
                ),
            )
