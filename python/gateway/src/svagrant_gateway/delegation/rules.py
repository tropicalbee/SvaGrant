"""Pure lifecycle rules shared by the routes; changes go through transition()."""

from collections.abc import Sequence
from datetime import datetime

from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.workflow import (
    IllegalTransition,
    derive_workflow_state,
    transition,
)

from .records import GrantRecord, OperationRecord, WorkflowRecord

PRE_DELEGATION = frozenset({"DRAFT", "AWAITING_DELEGATION"})


def move(machine: str, current: str, target: str) -> str:
    """Return the target state or fail with the fixed conflict error."""
    try:
        return str(transition(machine, current, target).value)
    except IllegalTransition:
        raise ApiError("CONFLICT") from None


def effective_grant_state(grant: GrantRecord, now: datetime) -> str:
    """Grants are EXPIRED on read once their expiry has passed (ADR-016)."""
    if grant.state in {"PROPOSED", "ACTIVE"} and grant.expires_at <= now:
        return move("grant", grant.state, "EXPIRED")
    return grant.state


def workflow_is_open(workflow: WorkflowRecord, now: datetime) -> bool:
    return workflow.state in PRE_DELEGATION and workflow.expires_at > now


def displayed_workflow_state(
    workflow: WorkflowRecord, operations: Sequence[OperationRecord], now: datetime
) -> str:
    """Stored state before delegation; the derived state afterwards (ADR-016)."""
    if workflow.state in PRE_DELEGATION:
        if workflow.expires_at <= now:
            return move("workflow", workflow.state, "EXPIRED")
        return workflow.state
    return str(
        derive_workflow_state(workflow.state, [item.state for item in operations]).value
    )
