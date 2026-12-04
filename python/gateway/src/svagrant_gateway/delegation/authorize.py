"""The one function that decides whether a delegation grant allows an operation."""

from datetime import datetime
from uuid import UUID

from svagrant_gateway.policy import Decision, GrantView, PolicyEngine

from .records import WORKFLOW_DELEGATION
from .repository import DelegationRepository


def _denied(code: str) -> Decision:
    return Decision(False, code, None, None)


def authorize_operation(
    repository: DelegationRepository,
    engine: PolicyEngine,
    grant_id: UUID,
    agent_ref: UUID,
    service_id: str,
    operation: str,
    subject_ref: UUID,
    now: datetime,
) -> Decision:
    """Read-only. The grant must belong to exactly this agent, subject, service
    and operation, and pass the policy engine's grant checks."""
    with repository.transaction() as tx:
        grant = tx.grant(grant_id)
    if (
        grant is None
        or grant.grant_type != WORKFLOW_DELEGATION
        or grant.agent_ref != agent_ref
    ):
        return _denied("GRANT_REQUIRED")
    if grant.subject_ref != subject_ref:
        return _denied("SUBJECT_MISMATCH")
    if grant.service_id != service_id or grant.operation != operation:
        return _denied("POLICY_DENIED")
    return engine.check_grant(
        GrantView(
            service_id=grant.service_id,
            operation=grant.operation,
            workflow_id=str(grant.workflow_id),
            subject_ref=str(grant.subject_ref),
            policy_version=grant.policy_version,
            expires_at=grant.expires_at,
            status=grant.state,
            max_executions=grant.max_executions,
            execution_count=grant.execution_count,
        ),
        now,
    )
