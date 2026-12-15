"""HELD-04: policy version changes midway (story.md 38.5; ADR-019, ADR-021)."""

import pytest


@pytest.fixture
def versioned(make_env, make_world, swap):
    """An environment on policy 1.0.0 plus a function that moves it to 2.0.0."""
    both = ("1.0.0", "2.0.0")
    old_registry, policy_dir = make_world("v1", versions=both, active="1.0.0")
    new_registry, _ = make_world("v2", versions=both, active="2.0.0")
    flow = make_env(old_registry, policy_dir)
    return flow, lambda: swap(flow, new_registry, policy_dir)


def assert_refused(response, code):
    assert response.status_code in range(400, 500), response.text
    assert response.json()["error"]["code"] == code, response.text


def test_HELD_04_consent_request_after_a_policy_change_needs_fresh_approval(versioned):
    """Expected: a delegation approved under policy 1.0.0 does not carry over to a
    registry that now names 2.0.0; the consent request is refused POLICY_CHANGED
    and no consent exists (ADR-019 Consequences: 'every open authorization on the
    old version fails with POLICY_CHANGED and needs fresh approval')."""
    flow, change_policy = versioned
    workflow = flow.active_workflow()
    change_policy()

    assert_refused(flow.request(workflow["workflow_id"]), "POLICY_CHANGED")

    assert flow.data.repository.consents == {}
    assert flow.data.verifier.calls == []


def test_HELD_04_pending_consent_is_superseded_by_a_policy_change(versioned):
    """Expected: a pending consent decided after the policy changed is refused
    POLICY_CHANGED, becomes SUPERSEDED and never reaches the verifier
    (api-reference.md Consents: decision checks; ADR-019)."""
    flow, change_policy = versioned
    _, view = flow.consent()
    change_policy()

    assert_refused(flow.decide(view["request_id"]), "POLICY_CHANGED")

    assert flow.stored(view["request_id"]).state == "SUPERSEDED"
    assert flow.data.repository.events == []
    assert flow.data.verifier.calls == []


@pytest.mark.parametrize("claimed_version", ["1.0.0", "2.0.0"])
def test_HELD_04_receipt_with_a_stale_or_future_policy_version_is_refused(
    versioned, claimed_version
):
    """Expected: after the registry moves to 2.0.0, a receipt carrying the old
    policy_version, or the new one that the consent never saw, is refused
    POLICY_CHANGED, stores no receipt and leaves the branch awaiting verification
    (ADR-021 receipt codes: 'differs from the request's or from the active
    policy is POLICY_CHANGED')."""
    flow, change_policy = versioned
    workflow, _consent, claims = flow.prepared(receipt=False)
    change_policy()
    claims["policy_version"] = claimed_version

    assert_refused(flow.receipt(claims), "POLICY_CHANGED")

    assert flow.data.repository.receipt_rows == {}
    assert flow.branch_state(workflow["workflow_id"]) == "AWAITING_VERIFICATION"


def test_HELD_04_operation_approval_after_a_policy_change_is_refused(versioned):
    """Expected: a verified receipt on 1.0.0 cannot be approved once the registry
    names 2.0.0: approval is refused POLICY_CHANGED and creates no operation grant
    (ADR-019 Consequences; api-reference.md Operations)."""
    flow, change_policy = versioned
    workflow, consent, _claims = flow.prepared(approved=False)
    change_policy()

    assert_refused(flow.approve(consent.operation_ref), "POLICY_CHANGED")

    assert not any(
        g.grant_type == "OPERATION_AUTHORIZATION"
        for g in flow.data.repository.grants.values()
    )
    assert flow.branch_state(workflow["workflow_id"]) == "AWAITING_OPERATION_APPROVAL"


def test_HELD_04_execute_after_a_policy_change_never_reaches_the_service(versioned):
    """Expected: a fully approved operation on 1.0.0 is refused POLICY_CHANGED at
    execute once the registry names 2.0.0, with no execution row and no service
    call (ADR-019 Consequences: 'every open authorization on the old version
    fails with POLICY_CHANGED')."""
    flow, change_policy = versioned
    workflow, _consent, _claims = flow.prepared()
    change_policy()

    assert_refused(flow.execute(workflow), "POLICY_CHANGED")

    assert flow.data.repository.execution_rows == {}
    assert flow.data.service.calls == []


def test_HELD_04_control_without_a_change_the_same_flow_executes(versioned):
    """Expected: the same two-version setup executes when the registry stays on
    1.0.0 (positive control)."""
    flow, _change_policy = versioned
    workflow, _consent, _claims = flow.prepared()

    assert flow.execute(workflow).status_code == 200
    assert len(flow.data.service.calls) == 1
