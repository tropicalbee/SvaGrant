"""Pure state transitions and parent derivation, without persistence or I/O."""

from collections.abc import Mapping, Sequence
from enum import StrEnum
from types import MappingProxyType

from svagrant_gateway.db.models import (
    CONSENT_STATES,
    EXECUTION_STATES,
    GRANT_STATES,
    VERIFICATION_STATES,
    WORKFLOW_STATES,
)

WorkflowState = StrEnum("WorkflowState", {state: state for state in WORKFLOW_STATES})
BranchState = StrEnum(
    "BranchState",
    {
        state: state
        for state in WORKFLOW_STATES
        if state not in {"DRAFT", "AWAITING_DELEGATION", "PARTIALLY_COMPLETED"}
    },
)
ConsentState = StrEnum("ConsentState", {state: state for state in CONSENT_STATES})
GrantState = StrEnum("GrantState", {state: state for state in GRANT_STATES})
VerificationState = StrEnum(
    "VerificationState", {state: state for state in VERIFICATION_STATES}
)
ExecutionState = StrEnum("ExecutionState", {state: state for state in EXECUTION_STATES})

ENUMS: Mapping[str, type[StrEnum]] = MappingProxyType(
    {
        "workflow": WorkflowState,
        "branch": BranchState,
        "consent": ConsentState,
        "grant": GrantState,
        "verification": VerificationState,
        "execution": ExecutionState,
    }
)
ALL_STATES = frozenset(value.value for kind in ENUMS.values() for value in kind)
BRANCH_TERMINAL = frozenset({"COMPLETED", "CANCELLED", "EXPIRED", "FAILED"})
BRANCH_PIPELINE = tuple(
    state
    for state in WORKFLOW_STATES
    if state in BranchState.__members__
    and state not in {"CANCELLED", "EXPIRED", "FAILED"}
)


def safe_name(value: object, allowed: Mapping[str, object] | frozenset[str]) -> str:
    return str(value) if isinstance(value, str) and value in allowed else "<invalid>"


class IllegalTransition(ValueError):
    """Only known machine and state names reach exception metadata."""

    def __init__(self, machine: object, current: object, target: object) -> None:
        self.machine = safe_name(machine, ENUMS)
        self.current = safe_name(current, ALL_STATES)
        self.target = safe_name(target, ALL_STATES)
        super().__init__(self.machine, self.current, self.target)


def table(
    kind: type[StrEnum], edges: Mapping[str, set[str]]
) -> Mapping[str, frozenset[str]]:
    return MappingProxyType(
        {state.value: frozenset(edges.get(state.value, set())) for state in kind}
    )


WORKFLOW_TRANSITIONS = table(
    WorkflowState,
    {
        "DRAFT": {"AWAITING_DELEGATION", "CANCELLED", "EXPIRED"},
        "AWAITING_DELEGATION": {"ACTIVE", "CANCELLED", "EXPIRED"},
        "ACTIVE": {"CANCELLED", "EXPIRED"},
    },
)
_branch_edges = {
    current: {target, "CANCELLED", "EXPIRED", "FAILED"}
    for current, target in zip(BRANCH_PIPELINE, BRANCH_PIPELINE[1:])
}
_branch_edges["ACTIVE"].add("AWAITING_CONSENT")
BRANCH_TRANSITIONS = table(BranchState, _branch_edges)
CONSENT_TRANSITIONS = table(
    ConsentState,
    {
        "PENDING": {"APPROVED", "REJECTED", "EXPIRED", "CANCELLED", "SUPERSEDED"},
        "APPROVED": {"EXPIRED", "SUPERSEDED"},
    },
)
GRANT_TRANSITIONS = table(
    GrantState,
    {
        "PROPOSED": {"ACTIVE", "CANCELLED", "EXPIRED"},
        "ACTIVE": {"RESERVED", "REVOKED", "EXPIRED"},
        "RESERVED": {"CONSUMED"},
    },
)
VERIFICATION_TRANSITIONS = table(
    VerificationState,
    {
        "NOT_STARTED": {"REQUEST_CREATED"},
        "REQUEST_CREATED": {"AWAITING_PRESENTATION", "EXPIRED"},
        "AWAITING_PRESENTATION": {"PRESENTATION_RECEIVED", "EXPIRED"},
        "PRESENTATION_RECEIVED": {"VERIFIED", "REJECTED"},
    },
)
EXECUTION_TRANSITIONS = table(
    ExecutionState,
    {
        "NOT_STARTED": {"AUTHORIZED"},
        "AUTHORIZED": {"IN_PROGRESS"},
        "IN_PROGRESS": {"SUCCEEDED", "FAILED", "UNKNOWN"},
        "UNKNOWN": {"SUCCEEDED", "FAILED"},
    },
)
TRANSITIONS = MappingProxyType(
    {
        "workflow": WORKFLOW_TRANSITIONS,
        "branch": BRANCH_TRANSITIONS,
        "consent": CONSENT_TRANSITIONS,
        "grant": GRANT_TRANSITIONS,
        "verification": VERIFICATION_TRANSITIONS,
        "execution": EXECUTION_TRANSITIONS,
    }
)


def state(machine: str, value: str) -> StrEnum:
    try:
        return ENUMS[machine](value)
    except (ValueError, TypeError, KeyError):
        raise IllegalTransition(machine, value, "<invalid>") from None


def transition(
    machine: str,
    current: str,
    target: str,
    *,
    execution_state: str | None = None,
    intent_changed: bool = False,
) -> StrEnum:
    if machine not in ENUMS:
        raise IllegalTransition(machine, current, target)
    before = state(machine, current)
    after = state(machine, target)
    if (
        machine == "branch"
        and before == "READY_FOR_EXECUTION"
        and after == "AWAITING_OPERATION_APPROVAL"
        and intent_changed
    ):
        return after
    if (
        machine == "branch"
        and before == "EXECUTING"
        and after == "READY_FOR_EXECUTION"
        and execution_state == "FAILED"
    ):
        return after
    if after not in TRANSITIONS[machine][before]:
        raise IllegalTransition(machine, current, target)
    return after


def release_reservation(grant_state: str, execution_state: str) -> GrantState:
    grant = state("grant", grant_state)
    execution = state("execution", execution_state)
    if grant != GrantState.RESERVED or execution != ExecutionState.FAILED:
        raise IllegalTransition("grant", grant, GrantState.ACTIVE)
    return GrantState.ACTIVE


def derive_workflow_state(
    pre_branch_state: str, branch_states: Sequence[str]
) -> WorkflowState:
    previous = state("workflow", pre_branch_state)
    branches = tuple(state("branch", value) for value in branch_states)
    if not branches:
        return WorkflowState(previous)
    if all(branch == BranchState.COMPLETED for branch in branches):
        return WorkflowState.COMPLETED
    open_branches = tuple(
        branch for branch in branches if branch not in BRANCH_TERMINAL
    )
    if open_branches:
        return WorkflowState(min(open_branches, key=BRANCH_PIPELINE.index))
    if BranchState.COMPLETED in branches:
        return WorkflowState.PARTIALLY_COMPLETED
    if all(branch == BranchState.CANCELLED for branch in branches):
        return WorkflowState.CANCELLED
    if all(branch == BranchState.EXPIRED for branch in branches):
        return WorkflowState.EXPIRED
    return WorkflowState.FAILED
