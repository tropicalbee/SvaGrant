"""HELD-02: services with different claim requirements (story.md 38.5)."""

import pytest

DEFAULT_CLAIMS = ["date_of_birth", "full_name"]
NARROW_CLAIMS = ["full_name"]


def test_HELD_02_consent_lists_exactly_the_policys_own_claims(
    env, make_env, make_world
):
    """Expected: the consent request lists exactly the claims of the active
    policy of that service, and nothing from another policy copy (api-reference.md
    Consents; ADR-019 'Requested claims must equal required_claims exactly')."""
    registry_dir, policy_dir = make_world("narrow", claims=NARROW_CLAIMS)
    narrow = make_env(registry_dir, policy_dir)

    _, default_view = env.consent()
    _, narrow_view = narrow.consent()

    assert default_view["requested_claims"] == DEFAULT_CLAIMS
    assert narrow_view["requested_claims"] == NARROW_CLAIMS
    stored = narrow.stored(narrow_view["request_id"])
    assert stored.claims == tuple(NARROW_CLAIMS)
    assert "date_of_birth" not in str(narrow_view)
    assert "date_of_birth" not in str(stored)


@pytest.mark.parametrize(
    "extra",
    [
        {"requested_claims": ["full_name", "gender"]},
        {"claims": ["full_name", "residential_address"]},
        {"approved_claims": DEFAULT_CLAIMS},
        {"required_claims": ["identity_number"]},
    ],
)
def test_HELD_02_agent_request_with_extra_claim_names_is_refused(
    make_env, make_world, extra
):
    """Expected: a consent request body that carries claim names is refused 422
    VALIDATION_ERROR and creates no consent (api-reference.md: 'any other field,
    including claims, is 422')."""
    registry_dir, policy_dir = make_world("narrow", claims=NARROW_CLAIMS)
    narrow = make_env(registry_dir, policy_dir)
    workflow = narrow.active_workflow()

    refused = narrow.request(workflow["workflow_id"], **extra)

    assert refused.status_code == 422, refused.text
    assert refused.json()["error"]["code"] == "VALIDATION_ERROR"
    assert narrow.data.repository.consents == {}
    for name in next(iter(extra.values())):
        assert name not in refused.text
    # Control: the same workflow accepts the plain request.
    assert narrow.request(workflow["workflow_id"]).status_code == 201


@pytest.mark.parametrize(
    "approved",
    [
        DEFAULT_CLAIMS,
        ["full_name", "gender"],
        ["date_of_birth"],
        [],
        ["full_name", "full_name"],
    ],
)
def test_HELD_02_wallet_cannot_approve_a_claim_outside_the_policy(
    make_env, make_world, approved
):
    """Expected: a wallet decision whose approved_claims differ from the stored
    policy claim set is refused 403 CLAIM_NOT_ALLOWED; the consent stays PENDING,
    no verifier is called (api-reference.md Consents; ADR-019)."""
    registry_dir, policy_dir = make_world("narrow", claims=NARROW_CLAIMS)
    narrow = make_env(registry_dir, policy_dir)
    _, view = narrow.consent()

    refused = narrow.decide(view["request_id"], approved_claims=approved)

    assert refused.status_code == 403, refused.text
    assert refused.json()["error"]["code"] == "CLAIM_NOT_ALLOWED"
    assert narrow.stored(view["request_id"]).state == "PENDING"
    assert narrow.data.repository.events == []
    assert narrow.data.verifier.calls == []


def test_HELD_02_control_exact_claim_set_is_approved(make_env, make_world):
    """Expected: the same setup approves when the wallet names exactly the
    policy's claim set (positive control)."""
    registry_dir, policy_dir = make_world("narrow", claims=NARROW_CLAIMS)
    narrow = make_env(registry_dir, policy_dir)
    _, view = narrow.consent()

    approved = narrow.decide(view["request_id"], approved_claims=NARROW_CLAIMS)

    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "APPROVED"
    _service, call = narrow.data.verifier.calls[0]
    assert call.required_claims == tuple(NARROW_CLAIMS)
