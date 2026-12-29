"""PRIV-01 / PRIV-08: desk tickets and pass codes reach their own citizen only."""

import json
import logging
from dataclasses import replace
from uuid import uuid4

import pytest
from test_alt import choose
from test_execution import ExecutionFlow
from test_execution import env as env
from test_service_client import call, reply
from test_verifier_client import ROOT, TOKEN, FakeHttp, good

from svagrant_gateway.consent import ChallengeRequest, VerifierError
from svagrant_gateway.consent.verifier import HttpVerifierClient
from svagrant_gateway.execution.client import Success, Unknown
from svagrant_gateway.registry import load_registry

TICKET = "7Q2F"
PASS_CODE = "K9WM"


def challenge(http: FakeHttp, method: str):
    service = load_registry(ROOT / "registry/services").private("demo-hospital")
    request = ChallengeRequest(
        challenge_ref=uuid4(),
        consent_request_id=uuid4(),
        verification_request_id=uuid4(),
        workflow_id=uuid4(),
        operation="book_appointment",
        policy_version="1.0.0",
        required_claims=("full_name",),
        expires_at=good_until(),
        verification_method=method,
    )
    return HttpVerifierClient({"demo-hospital": TOKEN}, [http]).create_challenge(
        service, request
    )


def good_until():
    from datetime import UTC, datetime, timedelta

    return datetime.now(UTC) + timedelta(minutes=10)


def test_PRIV_01_a_ticket_is_taken_for_the_desk_method_only() -> None:
    assert challenge(FakeHttp(good(ticket=TICKET)), "assisted_manual").ticket == TICKET
    with pytest.raises(VerifierError):
        challenge(FakeHttp(good(ticket=TICKET)), "sd_jwt_demo")


@pytest.mark.parametrize("ticket", ["7q2f", "7Q2", "7Q2FF", "0O1I", "7Q 2", 1234])
def test_PRIV_01_a_ticket_outside_the_alphabet_is_refused(ticket) -> None:
    with pytest.raises(VerifierError):
        challenge(FakeHttp(good(ticket=ticket)), "assisted_manual")


@pytest.mark.parametrize("status", [False, True])
def test_PRIV_01_execute_and_status_answers_carry_a_valid_pass_code(status) -> None:
    body = {"status": "SUCCEEDED", "service_result_ref": str(uuid4())}
    result = call(FakeHttp(reply(body | {"pass_code": PASS_CODE})), status=status)
    assert isinstance(result, Success) and result.pass_code == PASS_CODE
    for bad in ("k9wm", "K9WMX", "K10M"):
        http = FakeHttp(reply(body | {"pass_code": bad}))
        assert call(http, status=status) == Unknown()


def owner_view(env: ExecutionFlow, workflow: dict) -> dict:
    return env.client.get(f"/api/v1/citizen/workflows/{workflow['workflow_id']}").json()


def test_PRIV_08_the_desk_ticket_is_for_the_citizen_and_never_the_agent(
    env, caplog
) -> None:
    caplog.set_level(logging.DEBUG)
    workflow, consent = env.consent()
    before = owner_view(env, workflow)
    assert "desk_ticket" not in before and before["invitation"] is None
    chosen = choose(env, consent["request_id"])
    assert chosen.json()["desk_ticket"] == TICKET
    url = f"/api/v1/citizen/consents/{consent['request_id']}"
    assert env.client.get(url).json()["desk_ticket"] == TICKET
    assert owner_view(env, workflow)["desk_ticket"] == TICKET
    listed = env.client.get("/api/v1/citizen/workflows").json()["items"]
    assert [item["desk_ticket"] for item in listed] == [TICKET]
    agent = [
        env.client.get(path, headers=env.data.agent_headers()).text
        for path in (
            f"/api/v1/consents/{consent['request_id']}",
            f"/api/v1/workflows/{workflow['workflow_id']}",
        )
    ]
    pending = env.client.get(
        "/api/v1/wallet/consents/pending",
        params={"account_ref": str(env.data.owner.wallet_account)},
        headers=env.data.wallet_headers,
    ).text
    audit = repr([vars(row) for row in env.data.repository.audit_events])
    for text in (*agent, pending, audit, caplog.text):
        assert TICKET not in text and "desk_ticket" not in text
        assert "invitation" not in text
    env.client.cookies.clear()
    env.data.login(env.client, env.data.other)
    other = env.client.get(url)
    assert other.status_code == 404 and TICKET not in other.text


def test_PRIV_08_a_pass_code_reaches_its_holder_and_nobody_else(env, caplog) -> None:
    caplog.set_level(logging.DEBUG)
    workflow, _, _ = env.prepared()
    env.data.service.result = Success(
        status="SUCCEEDED", service_result_ref=uuid4(), pass_code=PASS_CODE
    )
    done = env.execute(workflow)
    assert done.json()["state"] == "SUCCEEDED"
    holder = env.client.get("/api/v1/citizen/bookings").json()["items"]
    assert [item["pass_code"] for item in holder] == [PASS_CODE]
    execution = f"/api/v1/operations/{done.json()['execution_id']}"
    agent = env.client.get(execution, headers=env.data.agent_headers()).text
    audit = repr([vars(row) for row in env.data.repository.audit_events])
    for text in (done.text, agent, audit, caplog.text):
        assert PASS_CODE not in text
    assert PASS_CODE not in json.dumps(owner_view(env, workflow))
    # The holder is whoever the branch is about: move it and the code moves with it.
    repo = env.data.repository
    for key, branch in repo.operations.items():
        repo.operations[key] = replace(branch, subject_ref=env.data.other.user_id)
    assert env.client.get("/api/v1/citizen/bookings").json()["items"] == []
