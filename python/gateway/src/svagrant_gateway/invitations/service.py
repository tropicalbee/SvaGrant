"""Invitation use cases (ADR-033).

The agent proposes, the workflow owner decides, and an invitation binds to a person
only when that person accepts it while signed in as themselves. Nothing here creates
a grant, a consent request or a verification request.
"""

import secrets
from dataclasses import replace
from datetime import datetime
from uuid import UUID, uuid4

from svagrant_gateway.audit import EventType, References
from svagrant_gateway.audit.transactions import denials
from svagrant_gateway.auth import AgentPrincipal, CitizenPrincipal
from svagrant_gateway.auth.principals import digest
from svagrant_gateway.delegation.context import Context
from svagrant_gateway.delegation.records import (
    INVITED_ROLE,
    OWNER_ROLE,
    InvitationRecord,
    WorkflowRecord,
)
from svagrant_gateway.delegation.repository import Transaction
from svagrant_gateway.policy.models import LONG_WAIT
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.workflows.service import planned_operation

from .client import LinkClient, LinkError
from .schemas import (
    AcceptResponse,
    DecisionResponse,
    InvitationCreate,
    InvitationResponse,
    invitation_response,
)

PENDING = "PENDING_OWNER_APPROVAL"
# An accepted invitation is judged by its branch, which its person may decline.
LIVE_STATUSES = frozenset({PENDING, "APPROVED"})


def is_open(workflow: WorkflowRecord, now: datetime) -> bool:
    """An invitation only matters while the workflow is active and unexpired."""
    return workflow.state == "ACTIVE" and workflow.expires_at > now


def _still_on(tx: Transaction, workflow: WorkflowRecord, now: datetime) -> bool:
    """Read under the workflow lock: a link made while a cancel waited for that lock
    stays live, and the stored state stays ACTIVE."""
    return is_open(workflow, now) and not tx.visit_cancelled(workflow.id)


def create_invitation(
    ctx: Context,
    principal: AgentPrincipal | CitizenPrincipal,
    workflow_id: UUID,
    body: InvitationCreate,
) -> UUID:
    """By the workflow's agent, or by its owner, who also approves it."""
    by_owner = isinstance(principal, CitizenPrincipal)
    with denials(ctx.repository) as denial, ctx.repository.transaction() as tx:
        workflow = tx.workflow(workflow_id, lock=True)
        if workflow is None or principal.ref != (
            workflow.owner_ref if by_owner else workflow.agent_ref
        ):
            raise ApiError("NOT_FOUND")
        agent_ref = None if by_owner else principal.ref
        if tx.user_ended(workflow.owner_ref, ctx.now):
            raise ApiError("GRANT_REQUIRED")
        try:
            service = ctx.registry.public(body.service_id)
        except KeyError:
            raise ApiError("NOT_FOUND") from None
        if body.operation not in service.operations:
            raise ApiError("NOT_FOUND")
        denial.references = References(
            subject_ref=workflow.owner_ref,
            agent_ref=agent_ref,
            workflow_id=workflow.id,
            service_id=body.service_id,
        )
        if workflow.demonstration:
            raise ApiError("POLICY_DENIED")
        policy = ctx.policies.get(
            (body.service_id, body.operation, service.policy_version)
        )
        if policy is None:
            raise ApiError("CONFLICT")
        if policy.delegation.subject_role != INVITED_ROLE:
            raise ApiError("POLICY_DENIED")
        branches = tx.operations(workflow.id)
        owner_branch = next(
            (item for item in branches if item.participant_role == OWNER_ROLE), None
        )
        # Only a confirmed appointment can be linked, so the owner's own operation must
        # have succeeded before anyone is invited to it.
        if (
            owner_branch is None
            or not is_open(workflow, ctx.now)
            or not tx.has_succeeded_execution(owner_branch.id)
        ):
            raise ApiError("CONFLICT")
        # One live invitation or branch per operation; the branch is picked by name.
        if any(
            item.operation == body.operation
            and item.participant_role == INVITED_ROLE
            and item.state != "CANCELLED"
            for item in branches
        ):
            raise ApiError("CONFLICT")
        for item in tx.invitations_for(workflow.id):
            if (
                item.service_id == body.service_id
                and item.operation == body.operation
                and item.status(ctx.now) in LIVE_STATUSES
            ):
                # The owner approves the one that is waiting instead of a second.
                if by_owner and item.status(ctx.now) == PENDING:
                    return item.id
                raise ApiError("CONFLICT")
        invitation = InvitationRecord(
            id=uuid4(),
            workflow_id=workflow.id,
            inviter_ref=workflow.owner_ref,
            service_id=body.service_id,
            operation=body.operation,
            issued_at=ctx.now,
            expires_at=min(ctx.now + LONG_WAIT, workflow.expires_at),
        )
        tx.add_invitation(invitation)
        tx.audit(
            EventType.INVITATION_CREATED,
            References(
                subject_ref=workflow.owner_ref,
                agent_ref=agent_ref,
                workflow_id=workflow.id,
                service_id=body.service_id,
            ),
        )
        return invitation.id


def read_invitation(
    ctx: Context, agent: AgentPrincipal, workflow_id: UUID, invitation_id: UUID
) -> InvitationResponse:
    with ctx.repository.transaction() as tx:
        invitation = tx.invitation(invitation_id)
        workflow = tx.workflow(workflow_id)
    if (
        invitation is None
        or workflow is None
        or invitation.workflow_id != workflow.id
        or workflow.agent_ref != agent.ref
    ):
        raise ApiError("NOT_FOUND")
    return invitation_response(invitation, invitation.status(ctx.now))


def decide_invitation(
    ctx: Context,
    links: LinkClient,
    citizen: CitizenPrincipal,
    invitation_id: UUID,
    decision: str,
) -> DecisionResponse:
    with ctx.repository.transaction() as tx:
        invitation = tx.invitation(invitation_id, lock=True)
        if invitation is None or invitation.inviter_ref != citizen.ref:
            raise ApiError("NOT_FOUND")
        # The owner can also stop a sent link that nobody has accepted yet.
        allowed = LIVE_STATUSES if decision == "REJECTED" else {PENDING}
        if invitation.status(ctx.now) not in allowed:
            raise ApiError("CONFLICT")
        if decision == "REJECTED":
            invitation = replace(invitation, revoked_at=ctx.now)
            tx.save_invitation(invitation)
            tx.audit(
                EventType.INVITATION_REJECTED,
                References(
                    subject_ref=citizen.ref,
                    workflow_id=invitation.workflow_id,
                    service_id=invitation.service_id,
                ),
            )
            return DecisionResponse(
                invitation_id=invitation.id,
                status=invitation.status(ctx.now),
                expires_at=invitation.expires_at,
            )
        workflow = tx.workflow(invitation.workflow_id, lock=True)
        if workflow is None or not _still_on(tx, workflow, ctx.now):
            raise ApiError("CONFLICT")
        # The reference is reserved before the call so a retry after a lost reply sends
        # the same pair; the attendant rejects a second reference for the workflow.
        # The attendant keeps one reference per workflow, so later invitations reuse it.
        reference = (
            next(
                (
                    item.appointment_ref
                    for item in (invitation, *tx.invitations_for(workflow.id))
                    if item.service_id == invitation.service_id and item.appointment_ref
                ),
                None,
            )
            or uuid4()
        )
        if invitation.appointment_ref is None:
            invitation = replace(invitation, appointment_ref=reference)
            tx.save_invitation(invitation)
        workflow_id = invitation.workflow_id
        service = ctx.registry.private(invitation.service_id)
    try:
        links.link(service, workflow_id, reference)
    except LinkError:
        raise ApiError("INTERNAL_ERROR") from None
    token = secrets.token_urlsafe(32)
    with ctx.repository.transaction() as tx:
        invitation = tx.invitation(invitation_id, lock=True)
        if (
            invitation is None
            or invitation.status(ctx.now) != PENDING
            or invitation.appointment_ref != reference
        ):
            raise ApiError("CONFLICT")
        workflow = tx.workflow(invitation.workflow_id, lock=True)
        if workflow is None or not _still_on(tx, workflow, ctx.now):
            raise ApiError("CONFLICT")
        invitation = replace(invitation, token_sha256=digest(token))
        tx.save_invitation(invitation)
        tx.audit(
            EventType.INVITATION_APPROVED,
            References(
                subject_ref=citizen.ref,
                workflow_id=invitation.workflow_id,
                service_id=invitation.service_id,
            ),
        )
        return DecisionResponse(
            invitation_id=invitation.id,
            status=invitation.status(ctx.now),
            expires_at=invitation.expires_at,
            token=token,
        )


def accept_invitation(
    ctx: Context, citizen: CitizenPrincipal, token: str
) -> AcceptResponse:
    with ctx.repository.transaction() as tx:
        invitation = tx.invitation_by_token(digest(token), lock=True)
        # One answer for an unknown, expired, rejected, pending or used token.
        if (
            invitation is None
            or invitation.appointment_ref is None
            or invitation.status(ctx.now) != "APPROVED"
        ):
            raise ApiError("NOT_FOUND")
        workflow = tx.workflow(invitation.workflow_id, lock=True)
        if workflow is None or not _still_on(tx, workflow, ctx.now):
            raise ApiError("NOT_FOUND")
        if invitation.inviter_ref == citizen.ref:
            raise ApiError("SUBJECT_MISMATCH")
        branches = tx.operations(workflow.id)
        own = [item for item in branches if item.subject_ref == citizen.ref]
        # Someone who said no may be asked again; anyone else already in may not.
        if any(item.state != "CANCELLED" for item in own):
            raise ApiError("CONFLICT")
        if any(
            item.operation == invitation.operation and item.state != "CANCELLED"
            for item in branches
        ):
            raise ApiError("CONFLICT")
        try:
            service = ctx.registry.public(invitation.service_id)
            policy = ctx.policies[
                (invitation.service_id, invitation.operation, service.policy_version)
            ]
        except KeyError:
            raise ApiError("NOT_FOUND") from None
        branch = planned_operation(
            workflow_id=workflow.id,
            role=INVITED_ROLE,
            subject_ref=citizen.ref,
            service_id=invitation.service_id,
            operation=invitation.operation,
            policy_version=policy.version,
            expires_at=workflow.expires_at,
        )
        if own:
            branch = replace(branch, participant_id=own[0].participant_id)
        tx.add_branch(branch)
        tx.save_invitation(
            replace(
                invitation,
                subject_ref=citizen.ref,
                participant_id=branch.participant_id,
                accepted_at=ctx.now,
            )
        )
        tx.audit(
            EventType.INVITATION_ACCEPTED,
            References(
                subject_ref=citizen.ref,
                workflow_id=workflow.id,
                operation_ref=branch.id,
                service_id=invitation.service_id,
            ),
        )
        return AcceptResponse(workflow_id=workflow.id, operation_ref=branch.id)
