"""Delegation use cases. Only the grant's subject decides; the backend sets limits."""

from dataclasses import replace
from datetime import timedelta
from typing import Literal
from uuid import UUID, uuid4

from svagrant_gateway.audit import EventType, References
from svagrant_gateway.audit.transactions import denials
from svagrant_gateway.auth import AgentPrincipal, CitizenPrincipal
from svagrant_gateway.auth.authorization import can_view_workflow, require_visible
from svagrant_gateway.registry.errors import ApiError

from .context import Context, workflow_access
from .records import WORKFLOW_DELEGATION, GrantRecord
from .rules import delegation_is_open, effective_grant_state, move
from .schemas import (
    DelegationRequest,
    GrantResponse,
    citizen_grant_response,
    grant_response,
)

Decision = Literal["approve", "reject", "revoke"]
BLOCKING_STATES = frozenset({"PROPOSED", "ACTIVE", "RESERVED"})


def request_delegation(
    ctx: Context, agent: AgentPrincipal, body: DelegationRequest
) -> UUID:
    with denials(ctx.repository) as denial, ctx.repository.transaction() as tx:
        workflow = tx.workflow(body.workflow_id, lock=True)
        if workflow is None:
            raise ApiError("NOT_FOUND")
        require_visible(can_view_workflow(agent, workflow_access(tx, workflow)))
        operations = tx.operations(workflow.id)
        planned = next(
            (item for item in operations if item.operation == body.operation), None
        )
        if planned is None:
            raise ApiError("NOT_FOUND")
        refs = References(
            subject_ref=planned.subject_ref,
            agent_ref=agent.ref,
            workflow_id=workflow.id,
            operation_ref=planned.id,
            service_id=planned.service_id,
        )
        denial.references = refs
        if tx.user_ended(planned.subject_ref, ctx.now):
            raise ApiError("GRANT_REQUIRED")
        decision = ctx.engine.check_delegation_request(
            planned.service_id, planned.operation, planned.participant_role
        )
        if not decision.allowed:
            raise ApiError(decision.code or "POLICY_DENIED")
        service = ctx.registry.public(planned.service_id)
        policy = ctx.policies[
            (planned.service_id, planned.operation, service.policy_version)
        ]
        if body.purpose != policy.purpose:
            raise ApiError("POLICY_DENIED")
        if planned.policy_version != policy.version:
            raise ApiError("POLICY_CHANGED")
        if not delegation_is_open(workflow, planned, ctx.now):
            raise ApiError("CONFLICT")
        pending = [
            item
            for item in tx.open_grants(workflow.id, planned.operation)
            if effective_grant_state(item, ctx.now) in BLOCKING_STATES
        ]
        if pending:
            raise ApiError("CONFLICT")
        if workflow.state == "DRAFT":
            tx.set_workflow_state(
                workflow.id, move("workflow", workflow.state, "AWAITING_DELEGATION")
            )
        grant = GrantRecord(
            id=uuid4(),
            subject_ref=planned.subject_ref,
            agent_ref=agent.ref,
            workflow_id=workflow.id,
            operation_ref=planned.id,
            participant_id=planned.participant_id,
            service_id=planned.service_id,
            operation=planned.operation,
            purpose=policy.purpose,
            grant_type=WORKFLOW_DELEGATION,
            policy_version=policy.version,
            max_executions=policy.delegation.max_executions,
            execution_count=0,
            state="PROPOSED",
            issued_at=ctx.now,
            expires_at=min(
                ctx.now + timedelta(seconds=policy.delegation.ttl_seconds),
                workflow.expires_at,
            ),
        )
        tx.add_grant(grant)
        tx.audit(
            EventType.DELEGATION_REQUESTED,
            replace(refs, grant_id=grant.id),
        )
        return grant.id


def read_grant(
    ctx: Context, principal: AgentPrincipal | CitizenPrincipal, grant_id: UUID
) -> GrantResponse:
    with ctx.repository.transaction() as tx:
        grant = tx.grant(grant_id)
    if grant is None:
        raise ApiError("NOT_FOUND")
    owner = (
        grant.agent_ref if isinstance(principal, AgentPrincipal) else grant.subject_ref
    )
    require_visible(principal.ref == owner)
    view = (
        grant_response
        if isinstance(principal, AgentPrincipal)
        else citizen_grant_response
    )
    return view(grant, effective_grant_state(grant, ctx.now))


def decide_grant(
    ctx: Context, citizen: CitizenPrincipal, grant_id: UUID, action: Decision
) -> GrantResponse:
    with denials(ctx.repository) as denial, ctx.repository.transaction() as tx:
        grant = tx.grant(grant_id)
        if grant is None:
            raise ApiError("NOT_FOUND")
        require_visible(grant.subject_ref == citizen.ref)
        workflow = (
            tx.workflow(grant.workflow_id, lock=True) if action == "approve" else None
        )
        grant = tx.grant(grant_id, lock=True)
        if grant is None:
            raise ApiError("NOT_FOUND")
        require_visible(grant.subject_ref == citizen.ref)
        refs = References(
            subject_ref=grant.subject_ref,
            agent_ref=grant.agent_ref,
            workflow_id=grant.workflow_id,
            operation_ref=grant.operation_ref,
            service_id=grant.service_id,
            grant_id=grant.id,
        )
        denial.references = refs
        status = effective_grant_state(grant, ctx.now)
        if action == "approve":
            target = move("grant", status, "ACTIVE")
            branch = next(
                (
                    item
                    for item in tx.operations(grant.workflow_id)
                    if item.id == grant.operation_ref
                ),
                None,
            )
            if (
                workflow is None
                or branch is None
                or workflow.state not in {"AWAITING_DELEGATION", "ACTIVE"}
                or not delegation_is_open(workflow, branch, ctx.now)
            ):
                raise ApiError("CONFLICT")
            try:
                current = ctx.registry.public(grant.service_id).policy_version
            except KeyError:
                raise ApiError("POLICY_DENIED") from None
            if current != grant.policy_version:
                raise ApiError("POLICY_CHANGED")
            if workflow.state == "AWAITING_DELEGATION":
                tx.set_workflow_state(
                    workflow.id, move("workflow", workflow.state, "ACTIVE")
                )
            if not tx.set_grant_state(grant.id, grant.state, target):
                raise ApiError("CONFLICT")
            tx.audit(
                EventType.DELEGATION_APPROVED,
                refs,
            )
            return grant_response(replace(grant, state=target), target)
        if action == "reject":
            target = move("grant", status, "CANCELLED")
            if not tx.set_grant_state(grant.id, grant.state, target):
                raise ApiError("CONFLICT")
            tx.audit(
                EventType.DELEGATION_REJECTED,
                refs,
            )
            return grant_response(replace(grant, state=target), target)
        target = move("grant", status, "REVOKED")
        if not tx.set_grant_state(grant.id, grant.state, target, ctx.now):
            raise ApiError("CONFLICT")
        tx.audit(EventType.GRANT_REVOKED, refs)
        return grant_response(replace(grant, state=target, revoked_at=ctx.now), target)
