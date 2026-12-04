"""ADR-016 transitions checked against independently written specification tables."""

from itertools import product

import pytest

from svagrant_gateway.workflow import (
    BranchState,
    ConsentState,
    ExecutionState,
    GrantState,
    IllegalTransition,
    VerificationState,
    WorkflowState,
    derive_workflow_state,
    release_reservation,
    transition,
)

PIPELINE = (
    "ACTIVE",
    "AWAITING_PRIVATE_INPUT",
    "AWAITING_CONSENT",
    "AWAITING_VERIFICATION",
    "AWAITING_OPERATION_APPROVAL",
    "READY_FOR_EXECUTION",
    "EXECUTING",
    "COMPLETED",
)
SPEC_STATES = {
    "workflow": (
        "DRAFT",
        "AWAITING_DELEGATION",
        *PIPELINE,
        "PARTIALLY_COMPLETED",
        "CANCELLED",
        "FAILED",
        "EXPIRED",
    ),
    "branch": (*PIPELINE, "CANCELLED", "FAILED", "EXPIRED"),
    "consent": (
        "PENDING",
        "APPROVED",
        "REJECTED",
        "EXPIRED",
        "CANCELLED",
        "SUPERSEDED",
    ),
    "grant": (
        "PROPOSED",
        "ACTIVE",
        "REVOKED",
        "EXPIRED",
        "RESERVED",
        "CONSUMED",
        "CANCELLED",
    ),
    "verification": (
        "NOT_STARTED",
        "REQUEST_CREATED",
        "AWAITING_PRESENTATION",
        "PRESENTATION_RECEIVED",
        "VERIFIED",
        "REJECTED",
        "EXPIRED",
    ),
    "execution": (
        "NOT_STARTED",
        "AUTHORIZED",
        "IN_PROGRESS",
        "SUCCEEDED",
        "FAILED",
        "UNKNOWN",
    ),
}
SPEC_EDGES = {
    "workflow": {
        "DRAFT": {"AWAITING_DELEGATION", "CANCELLED", "EXPIRED"},
        "AWAITING_DELEGATION": {"ACTIVE", "CANCELLED", "EXPIRED"},
        "ACTIVE": {"CANCELLED", "EXPIRED"},
    },
    "branch": {
        **{
            current: {target, "CANCELLED", "EXPIRED", "FAILED"}
            for current, target in zip(PIPELINE, PIPELINE[1:])
        },
        "ACTIVE": {
            "AWAITING_PRIVATE_INPUT",
            "AWAITING_CONSENT",
            "CANCELLED",
            "EXPIRED",
            "FAILED",
        },
    },
    "consent": {
        "PENDING": {"APPROVED", "REJECTED", "EXPIRED", "CANCELLED", "SUPERSEDED"},
        "APPROVED": {"EXPIRED", "SUPERSEDED"},
    },
    "grant": {
        "PROPOSED": {"ACTIVE", "CANCELLED", "EXPIRED"},
        "ACTIVE": {"RESERVED", "REVOKED", "EXPIRED"},
        "RESERVED": {"CONSUMED"},
    },
    "verification": {
        "NOT_STARTED": {"REQUEST_CREATED"},
        "REQUEST_CREATED": {"AWAITING_PRESENTATION", "EXPIRED"},
        "AWAITING_PRESENTATION": {"PRESENTATION_RECEIVED", "EXPIRED"},
        "PRESENTATION_RECEIVED": {"VERIFIED", "REJECTED"},
    },
    "execution": {
        "NOT_STARTED": {"AUTHORIZED"},
        "AUTHORIZED": {"IN_PROGRESS"},
        "IN_PROGRESS": {"SUCCEEDED", "FAILED", "UNKNOWN"},
        "UNKNOWN": {"SUCCEEDED", "FAILED"},
    },
}
ENUMS = {
    "workflow": WorkflowState,
    "branch": BranchState,
    "consent": ConsentState,
    "grant": GrantState,
    "verification": VerificationState,
    "execution": ExecutionState,
}
PAIRS = [
    (machine, before, after)
    for machine, states in SPEC_STATES.items()
    for before, after in product(states, repeat=2)
]
ALLOWED = [
    (machine, before, after)
    for machine, before, after in PAIRS
    if after in SPEC_EDGES[machine].get(before, set())
]
ILLEGAL = [
    (machine, before, after)
    for machine, before, after in PAIRS
    if after not in SPEC_EDGES[machine].get(before, set())
]


@pytest.mark.parametrize("machine,before,after", ALLOWED)
def test_workflow_every_adr016_allowed_transition(
    machine: str, before: str, after: str
) -> None:
    result = transition(machine, before, after)
    assert isinstance(result, ENUMS[machine])
    assert result == after


@pytest.mark.parametrize("machine,before,after", ILLEGAL)
def test_workflow_full_product_rejects_every_unlisted_pair(
    machine: str, before: str, after: str
) -> None:
    with pytest.raises(IllegalTransition) as caught:
        transition(machine, before, after)
    assert caught.value.args == (machine, before, after)


@pytest.mark.parametrize("machine", SPEC_STATES)
def test_workflow_enums_match_the_specification(machine: str) -> None:
    assert {state.value for state in ENUMS[machine]} == set(SPEC_STATES[machine])


@pytest.mark.parametrize(
    "before", ("DRAFT", "AWAITING_DELEGATION", "ACTIVE", "CANCELLED", "EXPIRED")
)
def test_workflow_no_branches_preserves_pre_branch_state(before: str) -> None:
    assert derive_workflow_state(before, []) == before


@pytest.mark.parametrize(
    "branches,expected",
    [
        (["COMPLETED", "COMPLETED"], "COMPLETED"),
        (["COMPLETED", "CANCELLED"], "PARTIALLY_COMPLETED"),
        (["COMPLETED", "AWAITING_CONSENT"], "AWAITING_CONSENT"),
        (["CANCELLED", "CANCELLED"], "CANCELLED"),
        (["EXPIRED", "EXPIRED"], "EXPIRED"),
        (["CANCELLED", "FAILED"], "FAILED"),
        (["CANCELLED", "EXPIRED"], "FAILED"),
        (["AWAITING_CONSENT", "EXECUTING"], "AWAITING_CONSENT"),
        (["FAILED", "ACTIVE"], "ACTIVE"),
        (["COMPLETED", "FAILED", "EXPIRED"], "PARTIALLY_COMPLETED"),
    ],
)
def test_workflow_parent_reflects_real_branch_outcomes(
    branches: list[str], expected: str
) -> None:
    original = list(branches)
    assert derive_workflow_state("ACTIVE", branches) == expected
    assert derive_workflow_state("ACTIVE", list(reversed(branches))) == expected
    assert branches == original


@pytest.mark.parametrize("first,second", list(product(PIPELINE[:-1], repeat=2)))
def test_workflow_earliest_open_pipeline_state_wins(first: str, second: str) -> None:
    expected = min((first, second), key=PIPELINE.index)
    assert derive_workflow_state("ACTIVE", [first, second]) == expected


@pytest.mark.parametrize(
    "grant,execution", list(product(SPEC_STATES["grant"], SPEC_STATES["execution"]))
)
def test_workflow_reservation_release_requires_definite_failure(
    grant: str, execution: str
) -> None:
    if (grant, execution) == ("RESERVED", "FAILED"):
        assert release_reservation(grant, execution) == "ACTIVE"
    else:
        with pytest.raises(IllegalTransition):
            release_reservation(grant, execution)


def test_workflow_unknown_inputs_fail_with_only_sanitized_state_metadata() -> None:
    marker = "TEST_PRIVATE_STATE_76E9"
    for args in [
        (marker, "ACTIVE", "CANCELLED"),
        ("grant", marker, "ACTIVE"),
        ("grant", "ACTIVE", marker),
    ]:
        with pytest.raises(IllegalTransition) as caught:
            transition(*args)
        assert marker not in str(caught.value)
        assert len(caught.value.args) == 3
    with pytest.raises(IllegalTransition):
        derive_workflow_state("ACTIVE", [marker])
    with pytest.raises(IllegalTransition):
        derive_workflow_state(marker, [])
