"""AUTH-05 / CONS-03: the citizen is told when a visit can no longer be booked.

The state is derived when a citizen reads; nothing stored and nothing the agent
reads changes.
"""

from datetime import timedelta
from uuid import UUID

import jwt
import pytest
from auth_support import keypair
from test_alt import choose, claims_for, error_code, verification_of
from test_challenge_reissue import reissue
from test_execution import ExecutionFlow
from test_execution import env as env
from test_invitations import delegation
from test_invitations import env as invite_env
from test_long_waits import DAY, QUARTER, citizen_views

from svagrant_gateway.execution.client import Unknown
from svagrant_gateway.registry import Registry
from svagrant_gateway.registry.models import ReceiptPublicJwk

__all__ = ["env", "invite_env"]
PASS = "issue_attendant_pass"
SECOND = timedelta(seconds=1)


def states(env: ExecutionFlow, workflow: dict) -> set[tuple[str, str]]:
    """(workflow, branch) as the owner reads them, alone and in the list."""
    return {
        (view["state"], view["operations"][0]["state"])
        for view in citizen_views(env, workflow)
    }


def agent_view(env: ExecutionFlow, workflow: dict) -> dict:
    response = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}",
        headers=env.data.agent_headers(keyed=False),
    )
    assert response.status_code == 200, response.text
    return response.json()


def trace_state(env: ExecutionFlow, workflow: dict) -> str:
    env.owner_headers = env.data.login(env.client, env.data.owner)
    response = env.client.get(
        f"/api/v1/citizen/workflows/{workflow['workflow_id']}/trace"
    )
    assert response.status_code == 200, response.text
    return response.json()["state"]


@pytest.mark.parametrize("method", ["assisted_manual", "sd_jwt_demo"])
def test_AUTH_05_a_refused_check_reads_as_failed_to_the_citizen_only(
    env, method
) -> None:
    workflow, consent = env.consent()
    if method == "assisted_manual":
        assert choose(env, consent["request_id"]).status_code == 200
        level = "assisted_unverified"
    else:
        assert env.decide(consent["request_id"]).status_code == 200
        level = "credential_demo"
    before = agent_view(env, workflow)
    assert states(env, workflow) == {("AWAITING_VERIFICATION",) * 2}
    refused = claims_for(
        env, workflow, consent, method=method, level=level, result="REJECTED"
    )
    assert env.receipt(refused).status_code == 200

    assert states(env, workflow) == {("FAILED", "FAILED")}
    assert trace_state(env, workflow) == "FAILED"
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_VERIFICATION"
    assert agent_view(env, workflow) == before
    # A refusal stays a refusal after the consent has ended.
    env.data.advance(DAY - SECOND)
    assert states(env, workflow) == {("FAILED", "FAILED")}


def test_AUTH_05_a_refused_invited_person_shows_the_owner_the_state_only(
    invite_env,
) -> None:
    """story.md 25.14: the owner learns the branch state, no reason and no time."""
    env = invite_env
    key, public = keypair()
    state = env.client.app.state
    attendant = state.registry.private("demo-attendant")
    state.registry = Registry(
        {
            "demo-hospital": state.registry.private("demo-hospital"),
            "demo-attendant": attendant.model_copy(
                update={"receipt_public_jwk": ReceiptPublicJwk(**public)}
            ),
        }
    )
    workflow = env.executed()
    workflow_id = workflow["workflow_id"]
    _, token = env.approved(workflow)
    branch = env.accept(token).json()["operation_ref"]
    grant = delegation(env, workflow).json()["grant_id"]
    asked = env.other_client.post(
        f"/api/v1/citizen/delegations/{grant}/approve", headers=env.other_headers
    )
    assert asked.status_code == 200, asked.text
    consent = env.request(workflow_id, operation=PASS).json()
    done = env.decide(
        consent["request_id"],
        wallet_account_ref=str(env.data.other.wallet_account),
        approved_claims=consent["requested_claims"],
    )
    assert done.status_code == 200, done.text

    def view(client) -> dict:
        response = client.get(f"/api/v1/citizen/workflows/{workflow_id}")
        assert response.status_code == 200, response.text
        return response.json()

    owner_before = view(env.client)
    claims = claims_for(
        env,
        workflow,
        consent,
        method="sd_jwt_demo",
        level="credential_demo",
        result="REJECTED",
        iss="demo-attendant",
        operation=PASS,
    )
    signed = jwt.encode(
        claims, key, algorithm="ES256", headers={"typ": "svagrant-receipt+jwt"}
    )
    received = env.receipt(claims, service="attendant", token=signed)
    assert received.status_code == 200, received.text

    invited = view(env.other_client)
    assert [(o["operation_ref"], o["state"]) for o in invited["operations"]] == [
        (branch, "FAILED")
    ]
    expected = owner_before | {
        "state": "PARTIALLY_COMPLETED",
        "operations": [
            o | {"state": "FAILED"} if o["operation_ref"] == branch else o
            for o in owner_before["operations"]
        ],
    }
    assert view(env.client) == expected
    stored = env.data.repository.operations[UUID(branch)]
    assert stored.state == "AWAITING_VERIFICATION"


def test_CONS_03_a_digital_check_is_over_only_when_the_consent_ends(env) -> None:
    started = env.data.now
    workflow, consent = env.consent()
    assert env.decide(consent["request_id"]).status_code == 200
    # The challenge has ended (five minutes), but the wallet can still get a new one.
    env.data.advance(timedelta(minutes=10))
    assert verification_of(env, consent).expires_at < env.data.now
    assert states(env, workflow) == {("AWAITING_VERIFICATION",) * 2}
    assert reissue(env, consent["request_id"]).status_code == 200
    env.data.advance(started + QUARTER - SECOND - env.data.now)
    assert states(env, workflow) == {("AWAITING_VERIFICATION",) * 2}
    env.data.advance(SECOND)
    assert states(env, workflow) == {("EXPIRED", "EXPIRED")}
    assert error_code(reissue(env, consent["request_id"])) == "CONSENT_EXPIRED"
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_VERIFICATION"


def test_CONS_03_a_desk_check_is_over_when_its_ticket_ends(env) -> None:
    """No new ticket can be asked for, so the desk's own end is final."""
    started = env.data.now
    workflow, consent = env.consent()
    env.data.verifier.expires_at = started + timedelta(hours=1)
    assert choose(env, consent["request_id"]).status_code == 200
    env.data.advance(timedelta(hours=1) - SECOND)
    assert states(env, workflow) == {("AWAITING_VERIFICATION",) * 2}
    env.data.advance(SECOND)
    assert env.stored(consent["request_id"]).expires_at > env.data.now
    assert states(env, workflow) == {("EXPIRED", "EXPIRED")}
    assert error_code(reissue(env, consent["request_id"])) == "CONFLICT"
    late = env.receipt(claims_for(env, workflow, consent))
    assert error_code(late) == "CONSENT_REQUIRED"


def phone_approval(env: ExecutionFlow) -> tuple[dict, timedelta]:
    """The receipt ends first, five minutes on."""
    workflow, _, _ = env.prepared()
    return workflow, timedelta(seconds=300)


def desk_approval(env: ExecutionFlow) -> tuple[dict, timedelta]:
    """A hospital clock five seconds ahead: the operation permission ends first."""
    workflow, consent = env.consent()
    env.data.verifier.expires_at = env.data.now + DAY
    assert choose(env, consent["request_id"]).status_code == 200
    now = int(env.data.now.timestamp())
    claims = claims_for(env, workflow, consent, iat=now + 5, exp=now + 905)
    assert env.receipt(claims).status_code == 200
    assert env.approve(env.stored(consent["request_id"]).operation_ref).is_success
    return workflow, timedelta(seconds=900)


@pytest.mark.parametrize("approval", [phone_approval, desk_approval])
def test_AUTH_05_an_approved_booking_is_bookable_until_it_reads_expired(
    env, approval
) -> None:
    workflow, lasts = approval(env)
    env.data.advance(lasts - SECOND)
    assert states(env, workflow) == {("READY_FOR_EXECUTION",) * 2}
    done = env.execute(workflow)
    assert done.json()["state"] == "SUCCEEDED", done.text


@pytest.mark.parametrize("approval", [phone_approval, desk_approval])
def test_AUTH_05_an_approval_the_agent_never_used_reads_expired(env, approval) -> None:
    workflow, lasts = approval(env)
    before = agent_view(env, workflow)
    env.data.advance(lasts)
    assert states(env, workflow) == {("EXPIRED", "EXPIRED")}
    assert trace_state(env, workflow) == "EXPIRED"
    assert agent_view(env, workflow) == before
    assert env.execute(workflow).status_code >= 400
    assert env.data.service.calls == []
    assert env.branch_state(workflow["workflow_id"]) == "READY_FOR_EXECUTION"


def test_AUTH_12_a_booking_already_sent_never_reads_expired(env) -> None:
    """An unanswered call leaves the branch EXECUTING and its execution UNKNOWN."""
    workflow, _, _ = env.prepared()
    env.data.service.result = Unknown()
    assert env.execute(workflow).json()["state"] == "UNKNOWN"
    env.data.advance(2 * DAY)
    assert states(env, workflow) == {("EXECUTING", "EXECUTING")}
