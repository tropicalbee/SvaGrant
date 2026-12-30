"""Pure lifecycle rules shared by the routes; changes go through transition()."""

from collections.abc import Sequence
from dataclasses import replace
from datetime import datetime

from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.workflow import (
    BRANCH_TERMINAL,
    IllegalTransition,
    derive_workflow_state,
    transition,
)

from .records import INVITED_ROLE, GrantRecord, OperationRecord, WorkflowRecord

PRE_DELEGATION = frozenset({"DRAFT", "AWAITING_DELEGATION"})
# A booking already sent to the service is not abandoned.
OUTLIVES_EXPIRY = BRANCH_TERMINAL | {"EXECUTING", "UNKNOWN"}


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


def invitee_branch_may_delegate(
    workflow: WorkflowRecord, branch: OperationRecord, now: datetime
) -> bool:
    """After the first delegation the workflow is stored ACTIVE. The only later
    delegation allowed is for a still-planned branch of an accepted invitee
    (ADR-033). Every other branch on an ACTIVE workflow stays refused."""
    return (
        workflow.state == "ACTIVE"
        and workflow.expires_at > now
        and branch.participant_role == INVITED_ROLE
        and branch.state == "ACTIVE"
    )


def delegation_is_open(
    workflow: WorkflowRecord, branch: OperationRecord, now: datetime
) -> bool:
    return workflow_is_open(workflow, now) or invitee_branch_may_delegate(
        workflow, branch, now
    )


def displayed_operations(
    workflow: WorkflowRecord, operations: Sequence[OperationRecord], now: datetime
) -> list[OperationRecord]:
    """Unfinished branches of an expired workflow read as EXPIRED; nothing is stored."""
    if workflow.expires_at > now:
        return list(operations)
    return [
        item
        if item.state in OUTLIVES_EXPIRY
        else replace(item, state=move("branch", item.state, "EXPIRED"))
        for item in operations
    ]


def displayed_workflow_state(
    workflow: WorkflowRecord, operations: Sequence[OperationRecord], now: datetime
) -> str:
    """Stored state before delegation; the derived state afterwards (ADR-016)."""
    if workflow.state in PRE_DELEGATION:
        if workflow.expires_at <= now:
            return move("workflow", workflow.state, "EXPIRED")
        return workflow.state
    shown = displayed_operations(workflow, operations, now)
    # A declined branch that was replaced is history and no longer decides the state.
    live = {item.operation for item in shown if item.state != "CANCELLED"}
    shown = [
        item
        for item in shown
        if item.state != "CANCELLED" or item.operation not in live
    ]
    return str(
        derive_workflow_state(workflow.state, [item.state for item in shown]).value
    )
