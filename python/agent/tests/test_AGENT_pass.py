"""AGENT-05/06: the shipped agent finishes the pass and a waiting booking.

The agent runs against the real gateway routes over the in-memory repositories of
the gateway's own tests; only the people's steps are driven by the test.
"""

from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import httpx
import jwt
import pytest
import yaml
from auth_support import keypair
from conftest import TOKEN
from fastapi.testclient import TestClient
from svagrant_gateway.execution.client import Failure, Success
from svagrant_gateway.execution.records import Intent
from svagrant_gateway.registry import Registry
from svagrant_gateway.registry.models import ReceiptPublicJwk
from test_invitations import InviteFixture, InviteFlow

from svagrant_agent.provider import Decision
from svagrant_agent.providers.scripted import DemoScriptedProvider, ScriptedProvider
from svagrant_agent.runner import Agent, Transcript
from svagrant_agent.tools import JOBS, Gateway

ROOT = Path(__file__).resolve().parents[3]
PASS = "issue_attendant_pass"


def test_AGENT_05_the_jobs_say_what_the_policy_files_say() -> None:
    found = {}
    for path in (ROOT / "policies").rglob("*.yaml"):
        policy = yaml.safe_load(path.read_text(encoding="utf-8"))
        found[policy["operation"]] = (
            policy["service_id"],
            policy["purpose"],
            sorted(policy["credential_requirements"]["required_claims"]),
        )
    assert found == {
        name: (job.service_id, job.purpose, sorted(job.claims))
        for name, job in JOBS.items()
    }


class World:
    def __init__(self, flow: InviteFlow, keys: dict, tmp_path: Path) -> None:
        self.flow, self.keys, self.tmp_path = flow, keys, tmp_path
        self.requests: list[httpx.Request] = []

    def bridge(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        response = self.flow.anonymous.request(
            request.method,
            request.url.raw_path.decode(),
            headers={
                k: v
                for k, v in request.headers.items()
                if k not in {"host", "content-length"}
            },
            content=request.content,
        )
        return httpx.Response(response.status_code, content=response.content)

    def run(self, job: str, workflow: dict, human) -> tuple[str, list[str]]:
        steps: list[str] = []
        clock = [0.0]

        def sleep(seconds: float) -> None:
            clock[0] += max(seconds, 1)
            step = human()
            if step:
                steps.append(step)

        gateway = Gateway(
            "https://gateway.test",
            self.flow.data.agent_token,
            self.flow.data.owner.user_id,
            transport=httpx.MockTransport(self.bridge),
            jobs=(job,),
        )
        transcript = Transcript(self.tmp_path / f"{uuid4()}.jsonl")
        try:
            result = Agent(
                DemoScriptedProvider(job),
                gateway,
                transcript=transcript,
                clock=lambda: clock[0],
                sleep=sleep,
                human_timeout=60,
                output=lambda line: None,
                job=job,
            ).run(workflow["workflow_id"])
        finally:
            gateway.close()
            transcript.close()
        return result, steps

    def person(self, subject, client, headers, form=None):
        """The next step this person can take, as their pages would."""
        flow, repo = self.flow, self.flow.repo

        def step() -> str | None:
            branch = next(
                b
                for b in repo.operations.values()
                if b.subject_ref == subject.user_id and b.state != "CANCELLED"
            )
            grant = next(
                (
                    g
                    for g in repo.grants.values()
                    if g.operation_ref == branch.id and g.state == "PROPOSED"
                ),
                None,
            )
            if grant is not None:
                done, name = (
                    client.post(
                        f"/api/v1/citizen/delegations/{grant.id}/approve",
                        headers=headers,
                    ),
                    "delegation",
                )
            elif branch.state == "AWAITING_CONSENT":
                consent = next(
                    c
                    for c in repo.consents.values()
                    if c.operation_ref == branch.id and c.state == "PENDING"
                )
                done, name = (
                    flow.decide(
                        str(consent.id),
                        wallet_account_ref=str(subject.wallet_account),
                        approved_claims=list(consent.claims),
                    ),
                    "consent",
                )
            elif branch.state == "AWAITING_VERIFICATION":
                done, name = self.present(branch), "verification"
            elif branch.state == "AWAITING_OPERATION_APPROVAL":
                done, name = (
                    flow.approve(branch.id, client=client, headers=headers),
                    "approval",
                )
            elif branch.state == "READY_FOR_EXECUTION" and form:
                return form(branch)
            else:
                return None
            assert done.status_code == 200, f"{name}: {done.text}"
            return name

        return step

    def present(self, branch):
        flow = self.flow
        consent = next(
            c
            for c in flow.repo.consents.values()
            if c.operation_ref == branch.id and c.state == "APPROVED"
        )
        verification = next(
            v
            for v in flow.repo.verifications.values()
            if v.consent_request_id == consent.id
        )
        now = int(flow.data.now.timestamp())
        claims = {
            "iss": branch.service_id,
            "aud": "svagrant-gateway",
            "jti": str(uuid4()),
            "iat": now,
            "exp": now + 300,
            "workflow_id": str(branch.workflow_id),
            "consent_request_id": str(consent.id),
            "verification_request_id": str(verification.id),
            "challenge_ref": str(consent.verifier_challenge_ref),
            "operation": branch.operation,
            "service_subject_ref": str(uuid4()),
            "policy_version": "1.0.0",
            "verification_method": "sd_jwt_demo",
            "assurance_level": "credential_demo",
            "result": "VERIFIED",
        }
        token = jwt.encode(
            claims,
            self.keys[branch.service_id],
            algorithm="ES256",
            headers={"typ": "svagrant-receipt+jwt"},
        )
        service = "hospital" if branch.service_id == "demo-hospital" else "attendant"
        return flow.receipt(claims, service=service, token=token)


@pytest.fixture
def world(monkeypatch, tmp_path):
    key_file = tmp_path / "gateway.jwk"
    key_file.write_text(
        jwt.algorithms.ECAlgorithm.to_jwk(keypair()[0], as_dict=False), "utf-8"
    )
    monkeypatch.setenv("SVAGRANT_GATEWAY_SIGNING_JWK_FILE", str(key_file))
    data = InviteFixture()
    pairs = {name: keypair() for name in ("demo-hospital", "demo-attendant")}
    data.receipt_key = pairs["demo-hospital"][0]
    with TestClient(data.app(), base_url="https://gateway.test") as client:
        flow = InviteFlow(data, client)
        state = client.app.state
        state.registry = Registry(
            {
                name: state.registry.private(name).model_copy(
                    update={"receipt_public_jwk": ReceiptPublicJwk(**pair[1])}
                )
                for name, pair in pairs.items()
            }
        )
        yield World(flow, {name: pair[0] for name, pair in pairs.items()}, tmp_path)
        flow.close()


def accepted(world: World) -> dict:
    flow = world.flow
    workflow = flow.executed()
    _, token = flow.approved(workflow)
    assert flow.accept(token).status_code == 200
    return workflow


def test_AGENT_05_a_pass_run_finishes_the_invited_persons_branch(world) -> None:
    flow = world.flow
    workflow = accepted(world)
    tara = world.person(flow.data.other, flow.other_client, flow.other_headers)
    result, steps = world.run(PASS, workflow, tara)
    assert result == "SUCCEEDED"
    assert steps == ["delegation", "consent", "verification", "approval"]
    assert len(flow.data.service.calls) == 2
    assert flow.data.service.calls[1][0].service_id == "demo-attendant"
    assert not [r for r in world.requests if r.url.path == "/api/v1/workflows"]


def test_CONS_03_the_invited_person_is_told_how_long_the_approval_works(
    world,
) -> None:
    flow = world.flow
    workflow = accepted(world)
    tara = world.person(flow.data.other, flow.other_client, flow.other_headers)
    path = f"/api/v1/citizen/workflows/{workflow['workflow_id']}"
    gateway = Gateway(
        "https://gateway.test",
        flow.data.agent_token,
        flow.data.other.user_id,
        transport=httpx.MockTransport(world.bridge),
        jobs=(PASS,),
    )
    args = {"workflow_id": workflow["workflow_id"], "operation": PASS}
    try:
        for tool in ("request_delegation", "request_consent"):
            assert gateway.call(tool, args).status == 201, tool
            tara()
        assert tara() == "verification"
    finally:
        gateway.close()
    mine = flow.other_client.get(path).json()
    received = flow.data.now + timedelta(seconds=300)
    assert datetime.fromisoformat(mine["answer_by"]) == datetime.fromtimestamp(
        int(received.timestamp()), UTC
    )
    assert "answer_by" not in flow.client.get(path).json()


def test_AGENT_05_a_pass_run_stops_when_the_permission_is_refused(world) -> None:
    flow = world.flow
    workflow = accepted(world)

    def reject() -> None:
        for grant in list(flow.repo.grants.values()):
            if grant.state == "PROPOSED":
                flow.other_client.post(
                    f"/api/v1/citizen/delegations/{grant.id}/reject",
                    headers=flow.other_headers,
                )

    result, _ = world.run(PASS, workflow, reject)
    assert result == "CANCELLED"
    assert not [
        c
        for c in flow.repo.consents.values()
        if c.subject_ref == flow.data.other.user_id
    ]


def test_AGENT_05_a_booking_waits_for_the_missing_private_form(world) -> None:
    flow = world.flow
    workflow = flow.active_workflow()
    flow.data.service.result = Failure(
        status="FAILED", code="PRIVATE_REFERENCE_INVALID"
    )
    waited = []

    def form(branch) -> str | None:
        if not flow.data.service.calls or len(waited) == 3:
            return None
        waited.append(1)
        # The citizen fills the form after a while; the hospital then syncs it.
        if len(waited) < 3:
            return None
        flow.data.service.result = Success(
            status="SUCCEEDED", service_result_ref=uuid4()
        )
        response = flow.client.post(
            "/api/v1/services/intents",
            json={
                "workflow_id": workflow["workflow_id"],
                "operation": "book_appointment",
                "intent_ref": str(Intent(uuid4(), 1).ref),
                "intent_version": 1,
            },
            headers={"Authorization": "Bearer " + flow.data.auth.tokens["hospital"]},
        )
        assert response.status_code == 200, response.text
        return "form"

    meera = world.person(flow.data.owner, flow.client, flow.owner_headers, form)
    result, steps = world.run("book_appointment", workflow, meera)
    assert result == "SUCCEEDED"
    assert steps == [
        "consent",
        "verification",
        "approval",
        "form",
        "approval",
    ]
    assert len(flow.data.service.calls) == 2


def test_AGENT_05_a_run_acts_on_its_own_branch_only(fake, tmp_path) -> None:
    """The gateway object allows both jobs, so only the run's own check is tried."""
    args = {"workflow_id": str(uuid4()), "operation": "book_appointment"}
    steps: list[dict] = []
    gateway = Gateway(
        "https://gateway.test",
        TOKEN,
        uuid4(),
        transport=httpx.MockTransport(fake.handle),
        jobs=tuple(JOBS),
    )
    transcript = Transcript(tmp_path / "own.jsonl")
    try:
        result = Agent(
            ScriptedProvider(
                [
                    Decision(name, args)
                    for name in ("execute_operation", "request_consent")
                ]
            ),
            gateway,
            transcript=transcript,
            events=steps.append,
            job=PASS,
        ).run()
    finally:
        gateway.close()
        transcript.close()
    assert [(step["tool"], step["error"]) for step in steps[:2]] == [
        ("execute_operation", "VALIDATION_ERROR"),
        ("request_consent", "VALIDATION_ERROR"),
    ]
    assert result == "FAILED_PROVIDER"
    assert fake.requests == []


@pytest.mark.parametrize(
    "tool",
    [
        "request_delegation",
        "request_consent",
        "execute_operation",
        "request_operation_approval",
        "get_private_input_link",
    ],
)
def test_AGENT_05_a_gateway_of_one_job_acts_on_no_other(fake, tool) -> None:
    gateway = Gateway(
        "https://gateway.test",
        TOKEN,
        uuid4(),
        transport=httpx.MockTransport(fake.handle),
        jobs=(PASS,),
    )
    args = {"workflow_id": str(uuid4()), "operation": "book_appointment"}
    # So that an execution would not be stopped by the state check instead.
    gateway.workflow_states[args["workflow_id"]] = "READY_FOR_EXECUTION"
    try:
        result = gateway.call(tool, args)
    finally:
        gateway.close()
    assert result.data == {"error": {"code": "VALIDATION_ERROR"}}
    assert fake.requests == []


def test_AGENT_05_a_restarted_pass_run_waits_for_the_waiting_permission(world) -> None:
    flow = world.flow
    workflow = accepted(world)
    first, _ = world.run(PASS, workflow, lambda: None)
    assert first == "WAITING_FOR_HUMAN"
    tara = world.person(flow.data.other, flow.other_client, flow.other_headers)
    asked = len(world.requests)
    waited: list[int] = []

    def later() -> str | None:
        waited.append(1)
        return tara() if len(waited) > 2 else None

    result, steps = world.run(PASS, workflow, later)
    assert result == "SUCCEEDED"
    assert steps == ["delegation", "consent", "verification", "approval"]
    # Nothing was asked for while it waited.
    consents = [
        r for r in world.requests[asked:] if r.url.path == "/api/v1/consents/request"
    ]
    assert len(consents) == 1


def test_AGENT_05_a_restarted_pass_run_takes_a_refusal_as_final(world) -> None:
    flow = world.flow
    workflow = accepted(world)
    first, _ = world.run(PASS, workflow, lambda: None)
    assert first == "WAITING_FOR_HUMAN"

    def reject() -> None:
        for grant in list(flow.repo.grants.values()):
            if grant.state == "PROPOSED":
                refused = flow.other_client.post(
                    f"/api/v1/citizen/delegations/{grant.id}/reject",
                    headers=flow.other_headers,
                )
                assert refused.status_code == 200, refused.text

    result, _ = world.run(PASS, workflow, reject)
    assert result == "CANCELLED"
    # One request for the invited branch, by the first run; none after the no.
    asked = [
        r
        for r in world.requests
        if r.method == "POST" and r.url.path == "/api/v1/delegations/request"
    ]
    assert len(asked) == 1


def test_AGENT_05_one_caller_with_both_jobs_finishes_the_pass(world) -> None:
    """What the MCP server's gateway is: the same tools, both operations."""
    flow = world.flow
    workflow = accepted(world)
    tara = world.person(flow.data.other, flow.other_client, flow.other_headers)
    gateway = Gateway(
        "https://gateway.test",
        flow.data.agent_token,
        flow.data.other.user_id,
        transport=httpx.MockTransport(world.bridge),
        jobs=tuple(JOBS),
    )
    pass_args = {"workflow_id": workflow["workflow_id"], "operation": PASS}
    view = {"workflow_id": workflow["workflow_id"]}
    try:
        for tool in ("request_delegation", "request_consent"):
            assert gateway.call(tool, pass_args).status == 201, tool
            tara()
        tara(), tara()
        assert gateway.call("execute_operation", pass_args).status == 0
        seen = gateway.call("get_workflow", view).data["operations"]
        assert [item["operation"] for item in seen] == ["book_appointment", PASS]
        done = gateway.call("execute_operation", pass_args)
        assert done.data["state"] == "SUCCEEDED", done.data
    finally:
        gateway.close()
