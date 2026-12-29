"""CONS-03 / AUTH-09: a visit waits a day; only the desk choice moves an end."""

from datetime import UTC, datetime, timedelta
from types import MappingProxyType

import pytest
from test_alt import (
    POLICY_KEY,
    choose,
    claims_for,
    error_code,
    events,
    verification_of,
)
from test_execution import ExecutionFlow
from test_execution import env as env

from svagrant_gateway.receipts import ALTERNATIVE_METHODS

DAY = timedelta(hours=24)
QUARTER = timedelta(minutes=15)


def ends(env: ExecutionFlow, consent: dict) -> tuple[datetime, datetime, datetime]:
    stored = env.stored(consent["request_id"])
    grant = next(
        g
        for g in env.data.repository.grants.values()
        if g.operation_ref == stored.operation_ref
        and g.grant_type == "WORKFLOW_DELEGATION"
    )
    return stored.expires_at, grant.expires_at, verification_of(env, consent).expires_at


def test_CONS_03_workflow_lasts_a_day_and_permissions_a_quarter_hour(env) -> None:
    started = env.data.now
    workflow, consent = env.consent()
    stored = env.data.repository.workflows[
        env.stored(consent["request_id"]).workflow_id
    ]
    assert stored.expires_at == started + DAY
    assert ends(env, consent) == (started + QUARTER,) * 3


def test_CONS_03_the_desk_choice_moves_the_ends_to_at_most_a_day(env) -> None:
    started = env.data.now
    workflow, consent = env.consent()
    env.data.advance(timedelta(minutes=5))
    env.data.verifier.expires_at = env.data.now + DAY - timedelta(minutes=5)
    assert choose(env, consent["request_id"]).status_code == 200
    # Never past the workflow, which ends a day after it was made.
    assert ends(env, consent) == (started + DAY,) * 3
    assert events(env).count("DESK_WAIT_EXTENDED") == 1
    env.data.advance(timedelta(hours=23))
    receipt = env.receipt(claims_for(env, workflow, consent))
    assert receipt.status_code == 200, receipt.text


def test_CONS_03_a_desk_challenge_of_25_hours_is_refused(env) -> None:
    started = env.data.now
    _, consent = env.consent()
    env.data.verifier.expires_at = started + timedelta(hours=25)
    assert choose(env, consent["request_id"]).status_code == 500
    assert ends(env, consent) == (started + QUARTER,) * 3
    assert "DESK_WAIT_EXTENDED" not in events(env)


def test_CONS_03_an_agent_or_another_citizen_cannot_move_the_end(env) -> None:
    started = env.data.now
    _, consent = env.consent()
    by_agent = choose(env, consent["request_id"], headers=env.data.agent_headers())
    assert by_agent.status_code == 401
    env.client.cookies.clear()
    other = env.data.login(env.client, env.data.other)
    by_other = choose(env, consent["request_id"], headers=other)
    assert (by_other.status_code, error_code(by_other)) == (404, "NOT_FOUND")
    assert ends(env, consent) == (started + QUARTER,) * 3
    assert "DESK_WAIT_EXTENDED" not in events(env)


def citizen_views(env: ExecutionFlow, workflow: dict) -> list[dict]:
    """The workflow as its owner reads it, alone and in the list."""
    env.owner_headers = env.data.login(env.client, env.data.owner)
    one = env.client.get(f"/api/v1/citizen/workflows/{workflow['workflow_id']}")
    listed = env.client.get("/api/v1/citizen/workflows")
    assert (one.status_code, listed.status_code) == (200, 200), one.text
    return [one.json(), listed.json()["items"][0]]


@pytest.mark.parametrize(
    "checked_after", [timedelta(hours=23), timedelta(minutes=1430)]
)
def test_CONS_03_answer_by_is_when_the_approval_can_no_longer_work(
    env, checked_after
) -> None:
    started = env.data.now
    workflow, consent = env.consent()
    env.data.verifier.expires_at = started + DAY
    assert choose(env, consent["request_id"]).status_code == 200
    env.data.advance(checked_after)
    now = env.data.now
    claims = claims_for(env, workflow, consent, exp=int(now.timestamp()) + 900)
    assert env.receipt(claims).status_code == 200
    # The permission ends a day after the workflow began, the receipt 15 minutes on.
    expected = min(started + DAY, datetime.fromtimestamp(claims["exp"], UTC))
    for view in citizen_views(env, workflow):
        assert datetime.fromisoformat(view["answer_by"]) == expected
        assert view["operations"][0]["state"] == "AWAITING_OPERATION_APPROVAL"
    agent = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}",
        headers=env.data.agent_headers(keyed=False),
    )
    assert "answer_by" not in agent.json()
    env.data.advance(expected - env.data.now)
    for view in citizen_views(env, workflow):
        assert view["operations"][0]["state"] == "EXPIRED"
        assert view["state"] == "EXPIRED"
        assert "answer_by" not in view


def test_CONS_03_only_the_desk_choice_moves_the_ends(env, monkeypatch) -> None:
    """A second listed method, standing for any digital one, keeps the 15 minutes."""
    started = env.data.now
    _, consent = env.consent()
    state = env.client.app.state
    policy = state.policies[POLICY_KEY]
    state.policies = MappingProxyType(
        {
            **state.policies,
            POLICY_KEY: policy.model_copy(
                update={"alternatives": (*policy.alternatives, "digital_id")}
            ),
        }
    )
    monkeypatch.setitem(ALTERNATIVE_METHODS, "digital_id", "sd_jwt_demo")
    assert choose(env, consent["request_id"], "digital_id").status_code == 200
    assert ends(env, consent)[:2] == (started + QUARTER,) * 2
    assert "DESK_WAIT_EXTENDED" not in events(env)


@pytest.mark.parametrize(
    "refused_after, end",
    [(timedelta(minutes=5), QUARTER), (timedelta(hours=2), timedelta(hours=2))],
)
def test_CONS_03_a_refused_id_ends_the_day_long_wait(env, refused_after, end) -> None:
    started = env.data.now
    workflow, consent = env.consent()
    env.data.verifier.expires_at = started + DAY
    assert choose(env, consent["request_id"]).status_code == 200
    env.data.advance(refused_after)
    refused = claims_for(env, workflow, consent, result="REJECTED")
    assert env.receipt(refused).status_code == 200
    assert ends(env, consent)[:2] == (started + end,) * 2
    assert events(env).count("DESK_WAIT_ENDED") == 1
    link = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}/private-input-link",
        params={"operation": "book_appointment"},
        headers=env.data.agent_headers(keyed=False),
    )
    # Open for the rest of the quarter hour; shut once that has passed.
    assert link.status_code == (200 if end > refused_after else 403)


def test_CONS_03_a_refused_wallet_proof_leaves_the_ends_alone(env) -> None:
    started = env.data.now
    workflow, consent = env.consent()
    assert env.decide(consent["request_id"]).status_code == 200
    refused = claims_for(
        env,
        workflow,
        consent,
        method="sd_jwt_demo",
        level="credential_demo",
        result="REJECTED",
    )
    assert env.receipt(refused).status_code == 200
    assert ends(env, consent)[:2] == (started + QUARTER,) * 2
    assert "DESK_WAIT_ENDED" not in events(env)
