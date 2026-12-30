"""CONS-09, PRIV-08, PRIV-10, AUTH-09: owner-approved invitations (ADR-033).

Real routes, rules and policy engine run; only the attendant link call is a recording
stub, and the HTTP client is tested separately against a fake transport.
"""

import hashlib
import json
import logging
from copy import deepcopy
from dataclasses import replace
from datetime import datetime, timedelta
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from auth_support import keypair
from delegation_support import Citizen, MemoryTransaction
from execution_support import ExecutionFixture, TimedMemoryIdempotency
from fastapi.testclient import TestClient
from privacy_support import assert_no_markers
from sqlalchemy.exc import IntegrityError
from test_execution import ExecutionFlow
from test_verifier_client import ROOT, TOKEN, FakeHttp, Reply

from svagrant_gateway.auth.repository import Identity
from svagrant_gateway.db.models import AuditEvent
from svagrant_gateway.invitations import HttpLinkClient, LinkError
from svagrant_gateway.main import create_app
from svagrant_gateway.registry import Registry, load_registry
from svagrant_gateway.registry.models import ReceiptPublicJwk

ATTENDANT = {"service_id": "demo-attendant", "operation": "issue_attendant_pass"}
HOSPITAL_REF = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")


class StubLinks:
    """Records every call the gateway makes to the attendant."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, UUID, UUID]] = []
        self.error: Exception | None = None

    def link(self, service, workflow_id, appointment_ref) -> None:
        self.calls.append((service.service_id, workflow_id, appointment_ref))
        if self.error is not None:
            raise self.error


class InviteFixture(ExecutionFixture):
    def __init__(self) -> None:
        super().__init__()
        self.links = StubLinks()
        self.third = Citizen(uuid4(), uuid4())
        self.auth.repository.users[self.third.wallet_account] = Identity(
            self.third.user_id, True
        )
        self.repository.users.add(self.third.user_id)

    def app(self):
        return create_app(
            auth_repository=self.auth.repository,
            auth_config=self.auth.config,
            auth_clock=self.auth.clock,
            delegation_repository=self.repository,
            consent_repository=self.repository,
            verifier_client=self.verifier,
            execution_repository=self.repository,
            service_client=self.service,
            idempotency_store=TimedMemoryIdempotency(self.auth.clock),
            link_client=self.links,
        )


class InviteFlow(ExecutionFlow):
    def __init__(self, data: InviteFixture, client: TestClient) -> None:
        super().__init__(data, client)
        self.other_headers = data.login(self.other_client, data.other)
        self.third_client = TestClient(client.app, base_url="https://gateway.test")
        self.third_client.__enter__()
        self.third_headers = data.login(self.third_client, data.third)
        self.anonymous = TestClient(client.app, base_url="https://gateway.test")

    def close(self) -> None:
        self.third_client.__exit__(None, None, None)
        super().close()

    @property
    def repo(self):
        return self.data.repository

    def executed(self) -> dict:
        workflow, _, _ = self.prepared()
        assert self.execute(workflow).status_code == 200
        return workflow

    def invite(self, workflow: dict, *, headers=None, **changes):
        return self.client.post(
            f"/api/v1/workflows/{workflow['workflow_id']}/invitations",
            json={**ATTENDANT, **changes},
            headers=headers or self.data.agent_headers(),
        )

    def decide_invite(
        self, invitation_id, decision="APPROVED", *, client=None, headers=None
    ):
        return (client or self.client).post(
            f"/api/v1/citizen/invitations/{invitation_id}/decision",
            json={"decision": decision},
            headers=headers or self.owner_headers,
        )

    def approved(self, workflow: dict) -> tuple[str, str]:
        created = self.invite(workflow)
        assert created.status_code == 201, created.text
        invitation_id = created.json()["invitation_id"]
        approved = self.decide_invite(invitation_id)
        assert approved.status_code == 200, approved.text
        return invitation_id, approved.json()["token"]

    def accept(self, token, *, client=None, headers=None):
        return (client or self.other_client).post(
            "/api/v1/citizen/invitations/accept",
            json={"token": token},
            headers=self.other_headers if headers is None else headers,
        )

    def invitation(self):
        return next(iter(self.repo.invitations.values()))


@pytest.fixture
def env():
    data = InviteFixture()
    data.receipt_key, public = keypair()
    with TestClient(data.app(), base_url="https://gateway.test") as client:
        flow = InviteFlow(data, client)
        state = client.app.state
        records = [
            state.registry.private(s.service_id) for s in state.registry.public_list()
        ]
        state.registry = Registry(
            {
                r.service_id: r.model_copy(
                    update={
                        "receipt_public_jwk": ReceiptPublicJwk(
                            **(
                                public
                                if r.service_id == "demo-hospital"
                                else keypair()[1]
                            )
                        )
                    }
                )
                for r in records
            }
        )
        yield flow
        flow.close()


def snapshot(env: InviteFlow) -> str:
    repo = env.repo
    parts = [
        repr(list(getattr(repo, name).values()))
        for name in (
            "invitations",
            "operations",
            "grants",
            "consents",
        )
    ]
    parts.append(
        repr(
            [
                {
                    column.name: getattr(row, column.name)
                    for column in AuditEvent.__table__.columns
                }
                for row in repo.audit_events
            ]
        )
    )
    return "\n".join(parts)


def seed_approved(env: InviteFlow, token: str) -> None:
    """An approved, unaccepted invitation written straight to the store. Create
    refuses a second live invitation, so tests of the accept-side guards seed one."""
    base = env.invitation()
    seeded = replace(
        base,
        id=uuid4(),
        token_sha256=hashlib.sha256(token.encode()).hexdigest(),
        appointment_ref=uuid4(),
        subject_ref=None,
        participant_id=None,
        accepted_at=None,
        revoked_at=None,
    )
    env.repo.invitations[seeded.id] = seeded


# Create


def test_P3_INVITE_create_returns_only_a_pending_invitation_and_no_token(env):
    workflow = env.executed()
    response = env.invite(workflow)
    assert response.status_code == 201, response.text
    body = response.json()
    assert set(body) == {"invitation_id", "status", "expires_at"}
    assert body["status"] == "PENDING_OWNER_APPROVAL"
    stored = env.invitation()
    assert str(stored.id) == body["invitation_id"]
    assert stored.inviter_ref == env.data.owner.user_id
    assert stored.token_sha256 is None and stored.appointment_ref is None
    assert stored.subject_ref is None and stored.participant_id is None
    assert env.data.links.calls == []
    expires = datetime.fromisoformat(body["expires_at"])
    assert expires == env.data.now + timedelta(hours=24)
    assert expires <= env.repo.workflows[stored.workflow_id].expires_at
    created = [e for e in env.repo.audit_events if e.event_type == "INVITATION_CREATED"]
    assert len(created) == 1
    assert created[0].subject_ref == env.data.owner.user_id
    assert created[0].agent_ref == env.data.agent_id


def test_P3_INVITE_create_expiry_never_outlives_the_workflow(env):
    workflow = env.executed()
    env.data.advance(timedelta(seconds=600))
    body = env.invite(workflow).json()
    expires = datetime.fromisoformat(body["expires_at"])
    assert expires == env.repo.workflows[env.invitation().workflow_id].expires_at
    assert expires < env.data.now + timedelta(hours=24)


def test_P3_INVITE_create_refused_leaves_no_row_and_no_attendant_call(env):
    executed = env.executed()
    unexecuted = env.active_workflow()
    expired = env.executed()
    attempts = [
        (
            404,
            "NOT_FOUND",
            lambda: env.invite(executed, headers=env.data.agent_headers(other=True)),
        ),
        (409, "CONFLICT", lambda: env.invite(unexecuted)),
        (404, "NOT_FOUND", lambda: env.invite(executed, service_id="demo-unknown")),
        (404, "NOT_FOUND", lambda: env.invite(executed, operation="other_operation")),
        (
            403,
            "POLICY_DENIED",
            lambda: env.invite(
                executed, service_id="demo-hospital", operation="book_appointment"
            ),
        ),
        (
            404,
            "NOT_FOUND",
            lambda: env.client.post(
                f"/api/v1/workflows/{uuid4()}/invitations",
                json=ATTENDANT,
                headers=env.data.agent_headers(),
            ),
        ),
        (
            422,
            "VALIDATION_ERROR",
            lambda: env.invite(executed, subject_ref=str(uuid4())),
        ),
        (
            422,
            "VALIDATION_ERROR",
            lambda: env.invite(executed, headers=env.data.agent_headers(keyed=False)),
        ),
    ]
    for status, code, attempt in attempts:
        response = attempt()
        assert (response.status_code, response.json()["error"]["code"]) == (
            status,
            code,
        )
    env.data.advance(timedelta(hours=24, seconds=1))
    late = env.invite(expired)
    assert (late.status_code, late.json()["error"]["code"]) == (409, "CONFLICT")
    assert env.repo.invitations == {}
    assert env.data.links.calls == []
    assert not [
        e for e in env.repo.audit_events if e.event_type == "INVITATION_CREATED"
    ]


def test_P3_INVITE_create_replay_returns_the_same_invitation_and_no_second_row(env):
    workflow = env.executed()
    key = uuid4()
    first = env.invite(workflow, headers=env.data.agent_headers(key=key))
    second = env.invite(workflow, headers=env.data.agent_headers(key=key))
    assert first.status_code == second.status_code == 201
    assert second.json() == first.json()
    assert "token" not in second.json()
    assert len(env.repo.invitations) == 1
    assert env.data.links.calls == []
    different = env.invite(
        workflow,
        headers=env.data.agent_headers(key=key),
        service_id="demo-hospital",
        operation="book_appointment",
    )
    assert different.status_code == 409
    assert different.json()["error"]["code"] == "CONFLICT"


def test_P3_INVITE_create_refuses_a_second_invitation_while_one_is_live(env):
    workflow = env.executed()
    conflict = (409, "CONFLICT")

    def second() -> tuple[int, str]:
        response = env.invite(workflow)
        return response.status_code, response.json().get("error", {}).get("code", "")

    first = env.invite(workflow).json()["invitation_id"]
    assert second() == conflict
    approved = env.decide_invite(first)
    assert approved.status_code == 200
    assert second() == conflict
    assert env.accept(approved.json()["token"]).status_code == 200
    assert second() == conflict
    assert len(env.repo.invitations) == 1
    assert len(env.data.links.calls) == 1
    created = [e for e in env.repo.audit_events if e.event_type == "INVITATION_CREATED"]
    assert len(created) == 1


def test_P3_INVITE_create_is_allowed_again_after_a_rejection(env):
    workflow = env.executed()
    first = env.invite(workflow).json()["invitation_id"]
    assert env.decide_invite(first, "REJECTED").status_code == 200
    assert env.invite(workflow).status_code == 201
    assert len(env.repo.invitations) == 2


def test_P3_INVITE_create_without_a_loaded_policy_is_a_conflict_not_a_server_error(
    env,
):
    workflow = env.executed()
    env.client.app.state.policies = {}
    response = env.invite(workflow)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert env.repo.invitations == {}


# Owner decision


def test_P3_INVITE_approval_is_refused_while_the_workflow_is_not_open(env):
    workflow = env.executed()
    stored = env.repo.workflows[UUID(workflow["workflow_id"])]
    cancelled_id = env.invite(workflow).json()["invitation_id"]
    env.repo.workflows[stored.id] = replace(stored, state="CANCELLED")
    cancelled = env.decide_invite(cancelled_id)
    assert (cancelled.status_code, cancelled.json()["error"]["code"]) == (
        409,
        "CONFLICT",
    )
    env.repo.workflows[stored.id] = stored
    # Outlive the workflow so only the workflow's own expiry can refuse the approval.
    env.repo.invitations[UUID(cancelled_id)] = replace(
        env.invitation(), expires_at=env.data.now + timedelta(hours=48)
    )
    env.data.advance(timedelta(hours=24, seconds=1))
    env.owner_headers = env.data.login(env.client, env.data.owner)
    expired = env.decide_invite(cancelled_id)
    assert (expired.status_code, expired.json()["error"]["code"]) == (409, "CONFLICT")
    assert env.data.links.calls == []
    assert env.invitation().appointment_ref is None
    assert env.invitation().token_sha256 is None
    assert not [
        e for e in env.repo.audit_events if e.event_type == "INVITATION_APPROVED"
    ]


def test_P3_INVITE_approval_links_once_and_returns_the_token_to_the_owner_only(
    env, caplog
):
    workflow = env.executed()
    created = env.invite(workflow)
    invitation_id = created.json()["invitation_id"]
    with caplog.at_level(logging.DEBUG):
        response = env.decide_invite(invitation_id)
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"invitation_id", "status", "expires_at", "token"}
    assert body["status"] == "APPROVED"
    token = body["token"]
    assert len(token) == 43
    ((service, workflow_id, reference),) = env.data.links.calls
    assert service == "demo-attendant"
    assert str(workflow_id) == workflow["workflow_id"]
    assert reference != HOSPITAL_REF
    stored = env.invitation()
    assert stored.appointment_ref == reference
    assert stored.token_sha256 == hashlib.sha256(token.encode()).hexdigest()
    assert token not in snapshot(env)
    assert token not in caplog.text
    replay = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}",
        headers=env.data.agent_headers(keyed=False),
    )
    assert token not in replay.text
    assert token not in env.invite(workflow, headers=env.data.agent_headers()).text


def test_P3_INVITE_only_the_owner_decides_and_every_other_caller_is_refused(env):
    workflow = env.executed()
    invitation_id = env.invite(workflow).json()["invitation_id"]
    for client, headers in (
        (env.other_client, env.other_headers),
        (env.third_client, env.third_headers),
    ):
        refused = env.decide_invite(invitation_id, client=client, headers=headers)
        assert refused.status_code == 404
        assert refused.json()["error"]["code"] == "NOT_FOUND"
    agent = env.client.post(
        f"/api/v1/citizen/invitations/{invitation_id}/decision",
        json={"decision": "APPROVED"},
        headers={"Authorization": "Bearer " + env.data.agent_token},
    )
    anonymous = env.anonymous.post(
        f"/api/v1/citizen/invitations/{invitation_id}/decision",
        json={"decision": "APPROVED"},
    )
    no_csrf = env.client.post(
        f"/api/v1/citizen/invitations/{invitation_id}/decision",
        json={"decision": "APPROVED"},
    )
    unknown = env.decide_invite(uuid4())
    bad = env.decide_invite(invitation_id, "MAYBE")
    assert [r.status_code for r in (agent, anonymous, no_csrf, unknown, bad)] == [
        401,
        401,
        403,
        404,
        422,
    ]
    assert env.data.links.calls == []
    assert (
        env.invitation().token_sha256 is None
        and env.invitation().appointment_ref is None
    )


def test_P3_INVITE_second_decision_is_409_and_changes_nothing(env):
    workflow = env.executed()
    invitation_id, token = env.approved(workflow)
    before = env.invitation()
    again = env.decide_invite(invitation_id, "APPROVED")
    assert again.status_code == 409
    assert again.json()["error"]["code"] == "CONFLICT"
    assert env.invitation() == before
    assert len(env.data.links.calls) == 1
    assert token not in again.text


def test_P3_INVITE_rejection_ends_the_invitation_without_an_attendant_call(env):
    workflow = env.executed()
    invitation_id = env.invite(workflow).json()["invitation_id"]
    response = env.decide_invite(invitation_id, "REJECTED")
    assert response.status_code == 200
    assert response.json() == {
        "invitation_id": invitation_id,
        "status": "REJECTED",
        "expires_at": response.json()["expires_at"],
    }
    assert env.data.links.calls == []
    assert env.invitation().token_sha256 is None
    again = env.decide_invite(invitation_id, "APPROVED")
    assert again.status_code == 409
    assert env.data.links.calls == []


def test_P3_INVITE_failed_link_keeps_it_pending_and_a_retry_sends_the_same_pair(env):
    workflow = env.executed()
    invitation_id = env.invite(workflow).json()["invitation_id"]
    env.data.links.error = LinkError()
    failed = env.decide_invite(invitation_id)
    assert failed.status_code == 500
    assert failed.json()["error"]["code"] == "INTERNAL_ERROR"
    assert "token" not in failed.text
    stored = env.invitation()
    assert stored.token_sha256 is None
    assert stored.status(env.data.now) == "PENDING_OWNER_APPROVAL"
    assert env.accept("x" * 43).status_code == 404
    env.data.links.error = None
    retry = env.decide_invite(invitation_id)
    assert retry.status_code == 200, retry.text
    first, second = env.data.links.calls
    assert first == second
    assert env.invitation().token_sha256 is not None


# Accept: authentication and uniform failure


def test_P3_INVITE_accept_needs_a_signed_in_citizen_and_the_token_is_no_credential(env):
    workflow = env.executed()
    _, token = env.approved(workflow)
    body = {"token": token}
    url = "/api/v1/citizen/invitations/accept"
    wallet = {"Authorization": "Bearer " + env.data.auth.tokens["wallet"]}
    service = {"Authorization": "Bearer " + env.data.auth.tokens["attendant"]}
    agent = {"Authorization": "Bearer " + env.data.agent_token}
    bearer = {"Authorization": "Bearer " + token}
    codes = [
        env.anonymous.post(url, json=body).status_code,
        env.anonymous.post(url, json=body, headers=wallet).status_code,
        env.anonymous.post(url, json=body, headers=service).status_code,
        env.anonymous.post(url, json=body, headers=agent).status_code,
        env.anonymous.post(url, json=body, headers=bearer).status_code,
        env.other_client.post(url, json=body, headers=bearer).status_code,
        env.anonymous.get(
            f"/api/v1/citizen/workflows/{workflow['workflow_id']}", headers=bearer
        ).status_code,
        env.anonymous.get("/api/v1/citizen/activity", headers=bearer).status_code,
    ]
    assert codes == [401] * 8
    csrf_missing = env.other_client.post(url, json=body)
    assert csrf_missing.status_code == 403
    assert env.invitation().subject_ref is None
    assert [
        o for o in env.repo.operations.values() if o.service_id == "demo-attendant"
    ] == []


def test_P3_INVITE_every_bad_token_gets_the_same_404(env):
    workflow = env.executed()
    _, used = env.approved(workflow)
    assert env.accept(used).status_code == 200
    soon_expired = "soon-expired-token"
    seed_approved(env, soon_expired)
    attempts = [
        "A" * 43,
        "",
        " ",
        "short",
        "A" * 64,
        "%00",
        used,
    ]
    replies = [
        env.accept(token, client=env.third_client, headers=env.third_headers)
        for token in attempts
    ]
    env.data.advance(timedelta(hours=24, seconds=1))
    env.third_headers = env.data.login(env.third_client, env.data.third)
    env.other_headers = env.data.login(env.other_client, env.data.other)
    replies.append(
        env.accept(soon_expired, client=env.third_client, headers=env.third_headers)
    )
    assert {r.status_code for r in replies} == {404}
    assert len({r.content for r in replies}) == 1
    assert replies[0].json() == {"error": {"code": "NOT_FOUND", "message": "Not found"}}
    assert env.accept(used).json() == replies[0].json()


def test_P3_INVITE_an_oversized_token_is_refused_by_the_schema_before_any_lookup(env):
    workflow = env.executed()
    _, token = env.approved(workflow)
    before = snapshot(env)
    for size in (65, 5000):
        refused = env.accept("A" * size)
        assert refused.status_code == 422
        assert refused.json()["error"]["code"] == "VALIDATION_ERROR"
    assert snapshot(env) == before
    assert env.accept(token).status_code == 200


def test_P3_INVITE_an_expired_invitation_is_refused_while_the_workflow_is_still_open(
    env,
):
    workflow = env.executed()
    invitation_id, token = env.approved(workflow)
    stored = env.repo.invitations[UUID(invitation_id)]
    env.repo.invitations[stored.id] = replace(
        stored, expires_at=env.data.now + timedelta(seconds=60)
    )
    env.data.advance(timedelta(seconds=61))
    assert env.repo.workflows[stored.workflow_id].expires_at > env.data.now
    refused = env.accept(token)
    assert refused.status_code == 404
    assert refused.json() == {"error": {"code": "NOT_FOUND", "message": "Not found"}}
    assert env.repo.invitations[stored.id].accepted_at is None


def test_P3_INVITE_single_use_self_accept_and_existing_participant(env):
    workflow = env.executed()
    _, token = env.approved(workflow)
    own = env.accept(token, client=env.client, headers=env.owner_headers)
    assert own.status_code == 403
    assert own.json()["error"]["code"] == "SUBJECT_MISMATCH"
    assert env.invitation().accepted_at is None
    assert env.accept(token).status_code == 200
    second = env.accept(token, client=env.third_client, headers=env.third_headers)
    assert second.status_code == 404
    # Create now refuses a second invitation, so seed an approved one directly to
    # reach the accept-side guard for a citizen who already participates.
    seed_approved(env, "seeded-token")
    duplicate = env.accept("seeded-token")
    assert duplicate.status_code == 409
    assert duplicate.json()["error"]["code"] == "CONFLICT"
    attendant = [
        o for o in env.repo.operations.values() if o.service_id == "demo-attendant"
    ]
    assert len(attendant) == 1


# Accept: result


@pytest.mark.parametrize("existing_service", ["demo-attendant", "demo-hospital"])
def test_CONS_09_FIX_MINOR_duplicate_operation_is_refused(env, existing_service):
    workflow = env.executed()
    _, token = env.approved(workflow)
    first = env.accept(token)
    assert first.status_code == 200, first.text
    ref = UUID(first.json()["operation_ref"])
    env.repo.operations[ref] = replace(
        env.repo.operations[ref], service_id=existing_service
    )
    # Seed a separately approved token to exercise the acceptance guard even
    # though normal creation already refuses a second live invitation.
    seed_approved(env, "duplicate-operation-token")
    before = snapshot(env)
    response = env.accept(
        "duplicate-operation-token", client=env.third_client, headers=env.third_headers
    )
    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "CONFLICT"
    assert snapshot(env) == before


def test_P3_INVITE_accept_creates_a_participant_and_a_planned_branch_only(env):
    workflow = env.executed()
    invitation_id, token = env.approved(workflow)
    response = env.accept(token)
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"workflow_id", "operation_ref"}
    assert body["workflow_id"] == workflow["workflow_id"]
    stored = env.repo.invitations[UUID(invitation_id)]
    assert stored.subject_ref == env.data.other.user_id
    assert stored.accepted_at == env.data.now
    assert stored.status(env.data.now) == "ACCEPTED"
    branch = env.repo.operations[UUID(body["operation_ref"])]
    assert stored.participant_id == branch.participant_id
    assert branch.participant_role == "invited_participant"
    assert branch.subject_ref == env.data.other.user_id
    assert (branch.service_id, branch.operation) == (
        "demo-attendant",
        "issue_attendant_pass",
    )
    assert branch.policy_version == "1.0.0"
    assert branch.state == "ACTIVE"
    assert branch.expires_at == stored.expires_at
    path = f"/api/v1/citizen/workflows/{workflow['workflow_id']}"
    invitee = env.other_client.get(path)
    assert invitee.status_code == 200
    assert body["operation_ref"] in {
        o["operation_ref"] for o in invitee.json()["operations"]
    }
    assert env.client.get(path).status_code == 200
    agent = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}",
        headers=env.data.agent_headers(keyed=False),
    )
    assert agent.status_code == 200
    assert env.third_client.get(path).status_code == 404


def test_P3_INVITE_accept_on_a_workflow_that_is_not_active_gets_the_uniform_404(
    env,
):
    workflow = env.executed()
    _, token = env.approved(workflow)
    stored = env.repo.workflows[UUID(workflow["workflow_id"])]
    env.repo.workflows[stored.id] = replace(stored, state="CANCELLED")
    refused = env.accept(token)
    assert refused.status_code == 404
    assert refused.json() == {"error": {"code": "NOT_FOUND", "message": "Not found"}}
    assert env.invitation().accepted_at is None
    assert [
        o for o in env.repo.operations.values() if o.service_id == "demo-attendant"
    ] == []
    env.repo.workflows[stored.id] = stored
    assert env.accept(token).status_code == 200


def test_P3_INVITE_PRIV_08_an_invitee_sees_only_their_own_branch_and_no_owner_or_agent(
    env,
):
    workflow = env.executed()
    _, token = env.approved(workflow)
    branch_id = env.accept(token).json()["operation_ref"]
    path = f"/api/v1/citizen/workflows/{workflow['workflow_id']}"
    seen = env.other_client.get(path)
    assert seen.status_code == 200
    body = seen.json()
    assert "subject_ref" not in body and "agent_ref" not in body
    assert [o["operation_ref"] for o in body["operations"]] == [branch_id]
    assert body["operations"][0]["service_id"] == "demo-attendant"
    owner_id, agent_id = str(env.data.owner.user_id), str(env.data.agent_id)
    assert owner_id not in seen.text and agent_id not in seen.text
    owner_branch = next(
        o
        for o in env.repo.operations.values()
        if o.subject_ref == env.data.owner.user_id
    )
    assert str(owner_branch.id) not in seen.text
    full = env.client.get(path).json()
    assert full["subject_ref"] == owner_id and full["agent_ref"] == agent_id
    assert len(full["operations"]) == 2
    agent = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}",
        headers=env.data.agent_headers(keyed=False),
    ).json()
    assert agent["subject_ref"] == owner_id and len(agent["operations"]) == 2


def test_P3_INVITE_CONS_09_acceptance_grants_nothing_and_exposes_nothing(env):
    workflow = env.executed()
    owner_grants = [
        g for g in env.repo.grants.values() if g.subject_ref == env.data.owner.user_id
    ]
    consent_id = next(iter(env.repo.consents))
    counts = (
        len(env.repo.grants),
        len(env.repo.consents),
        len(env.repo.verifications),
        len(env.repo.receipt_rows),
    )
    _, token = env.approved(workflow)
    assert env.accept(token).status_code == 200
    assert (
        len(env.repo.grants),
        len(env.repo.consents),
        len(env.repo.verifications),
        len(env.repo.receipt_rows),
    ) == counts
    invitee = env.data.other.user_id
    assert not [g for g in env.repo.grants.values() if g.subject_ref == invitee]
    assert not [c for c in env.repo.consents.values() if c.subject_ref == invitee]
    for grant in owner_grants:
        assert (
            env.other_client.post(
                f"/api/v1/citizen/delegations/{grant.id}/approve",
                headers=env.other_headers,
            ).status_code
            == 404
        )
        assert (
            env.other_client.get(f"/api/v1/citizen/delegations/{grant.id}").status_code
            == 404
        )
    assert (
        env.other_client.get(f"/api/v1/citizen/consents/{consent_id}").status_code
        == 404
    )
    owner_branch = next(
        o
        for o in env.repo.operations.values()
        if o.subject_ref == env.data.owner.user_id
    )
    assert (
        env.other_client.post(
            f"/api/v1/citizen/operations/{owner_branch.id}/approve",
            headers=env.other_headers,
        ).status_code
        == 404
    )


def delegation(env: InviteFlow, workflow: dict, **changes):
    return env.client.post(
        "/api/v1/delegations/request",
        json={
            "workflow_id": workflow["workflow_id"],
            "operation": "issue_attendant_pass",
            "purpose": "attendant_registration",
            **changes,
        },
        headers=env.data.agent_headers(),
    )


def test_P3_INVITE_AUTH_09_invitee_branch_needs_the_invitees_own_approval(env):
    workflow = env.executed()
    _, token = env.approved(workflow)
    assert env.accept(token).status_code == 200
    requested = delegation(env, workflow)
    assert requested.status_code == 201, requested.text
    grant = requested.json()
    assert grant["status"] == "PROPOSED"
    assert grant["subject_ref"] == str(env.data.other.user_id)
    owner = env.client.post(
        f"/api/v1/citizen/delegations/{grant['grant_id']}/approve",
        headers=env.owner_headers,
    )
    assert owner.status_code == 404
    assert env.repo.grants[UUID(grant["grant_id"])].state == "PROPOSED"
    approved = env.other_client.post(
        f"/api/v1/citizen/delegations/{grant['grant_id']}/approve",
        headers=env.other_headers,
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "ACTIVE"
    assert env.repo.workflows[UUID(workflow["workflow_id"])].state == "ACTIVE"


def test_P3_INVITE_AUTH_09_an_active_workflow_still_refuses_every_other_delegation(env):
    workflow = env.executed()
    owner_again = delegation(
        env, workflow, operation="book_appointment", purpose="patient_registration"
    )
    assert owner_again.status_code == 409
    assert owner_again.json()["error"]["code"] == "CONFLICT"
    _, token = env.approved(workflow)
    accepted = env.accept(token).json()
    branch_id = UUID(accepted["operation_ref"])
    branch = env.repo.operations[branch_id]
    env.repo.operations[branch_id] = replace(branch, state="AWAITING_CONSENT")
    assert delegation(env, workflow).status_code == 409
    env.repo.operations[branch_id] = branch
    requested = delegation(env, workflow)
    assert requested.status_code == 201
    grant_id = UUID(requested.json()["grant_id"])
    env.repo.operations[branch_id] = replace(branch, state="AWAITING_CONSENT")
    refused = env.other_client.post(
        f"/api/v1/citizen/delegations/{grant_id}/approve", headers=env.other_headers
    )
    assert refused.status_code == 409
    assert env.repo.grants[grant_id].state == "PROPOSED"
    env.repo.operations[branch_id] = branch
    env.data.advance(timedelta(hours=24, seconds=1))
    assert delegation(env, workflow).status_code == 409
    env.other_headers = env.data.login(env.other_client, env.data.other)
    expired = env.other_client.post(
        f"/api/v1/citizen/delegations/{grant_id}/approve", headers=env.other_headers
    )
    assert expired.status_code == 409


# Audit


def test_P3_INVITE_audit_events_carry_references_only(env):
    workflow = env.executed()
    _, token = env.approved(workflow)
    assert env.accept(token).status_code == 200
    rows = {
        e.event_type: e
        for e in env.repo.audit_events
        if e.event_type.startswith("INVITATION_")
    }
    assert set(rows) == {
        "INVITATION_CREATED",
        "INVITATION_APPROVED",
        "INVITATION_ACCEPTED",
    }
    assert rows["INVITATION_APPROVED"].subject_ref == env.data.owner.user_id
    assert rows["INVITATION_APPROVED"].agent_ref is None
    assert rows["INVITATION_CREATED"].subject_ref == env.data.owner.user_id
    assert rows["INVITATION_ACCEPTED"].subject_ref == env.data.other.user_id
    assert rows["INVITATION_ACCEPTED"].agent_ref is None
    text = json.dumps([str(vars(e)) for e in env.repo.audit_events])
    assert token not in text
    assert hashlib.sha256(token.encode()).hexdigest() not in text
    assert_no_markers(text)
    invitee = env.other_client.get("/api/v1/citizen/activity").json()["items"]
    owner = env.client.get("/api/v1/citizen/activity").json()["items"]
    assert [
        i["result"] for i in invitee if i["event_type"] == "INVITATION_ACCEPTED"
    ] == ["ACCEPTED"]
    assert not [i for i in owner if i["event_type"] == "INVITATION_ACCEPTED"]
    assert [i["result"] for i in owner if i["event_type"] == "INVITATION_CREATED"] == [
        "CREATED"
    ]
    assert [i["result"] for i in owner if i["event_type"] == "INVITATION_APPROVED"] == [
        "APPROVED"
    ]
    assert not [i for i in invitee if i["event_type"] == "INVITATION_APPROVED"]
    assert token not in json.dumps(invitee) + json.dumps(owner)


def test_PRIV_07_an_invited_person_never_reads_a_workflow_as_a_demonstration(env):
    workflow = env.executed()
    _, token = env.approved(workflow)
    assert env.accept(token).status_code == 200
    ref = UUID(workflow["workflow_id"])
    env.repo.workflows[ref] = replace(env.repo.workflows[ref], demonstration=True)

    def marks(client):
        items = client.get("/api/v1/citizen/activity").json()["items"]
        return {i["demonstration"] for i in items if i["workflow_id"] == str(ref)}

    assert marks(env.client) == {True}
    assert marks(env.other_client) == {False}


def test_P3_INVITE_rejection_is_audited_by_reference_and_failed_link_is_not(env):
    workflow = env.executed()
    first = env.invite(workflow).json()["invitation_id"]
    env.data.links.error = LinkError()
    assert env.decide_invite(first).status_code == 500
    assert not [
        e for e in env.repo.audit_events if e.event_type == "INVITATION_APPROVED"
    ]
    assert env.decide_invite(first, "REJECTED").status_code == 200
    rejected = [
        e for e in env.repo.audit_events if e.event_type == "INVITATION_REJECTED"
    ]
    assert len(rejected) == 1
    assert rejected[0].subject_ref == env.data.owner.user_id
    assert rejected[0].workflow_id == UUID(workflow["workflow_id"])
    items = env.client.get("/api/v1/citizen/activity").json()["items"]
    assert [i["result"] for i in items if i["event_type"] == "INVITATION_REJECTED"] == [
        "REJECTED"
    ]
    assert_no_markers(json.dumps([str(vars(e)) for e in env.repo.audit_events]))


# Link client


def link_call(http, *, credentials=None):
    service = load_registry(ROOT / "registry/services").private("demo-attendant")
    client = HttpLinkClient(
        {"demo-attendant": TOKEN} if credentials is None else credentials, [http]
    )
    workflow_id, reference = uuid4(), uuid4()
    client.link(service, workflow_id, reference)
    return workflow_id, reference


def linked(**headers) -> Reply:
    return Reply(
        200, b'{"status":"LINKED"}', {"Content-Type": "application/json", **headers}
    )


def test_P3_INVITE_PRIV_10_link_payload_is_exactly_workflow_and_reference():
    http = FakeHttp(linked())
    workflow_id, reference = link_call(http)
    (sent,) = http.requests
    assert sent.full_url == "http://attendant.svagrant.localhost/appointments/links"
    assert sent.get_method() == "POST"
    assert sent.get_header("Authorization") == "Bearer " + TOKEN
    assert sent.timeout == 10
    assert json.loads(sent.data) == {
        "workflow_id": str(workflow_id),
        "appointment_ref": str(reference),
    }


@pytest.mark.parametrize(
    "reply",
    [
        Reply(200, b'{"status":"OTHER"}', {}),
        Reply(200, b'{"status":"LINKED","extra":"x"}', {}),
        Reply(200, b"not json", {}),
        Reply(200, b'{"status":"LINKED"}' + b" " * 20000, {}),
        Reply(409, b'{"status":"LINKED"}', {}),
        Reply(500, b"{}", {}),
        Reply(302, b"{}", {"Location": "http://other.test/appointments/links"}),
        TimeoutError("late"),
        OSError("down"),
    ],
)
def test_P3_INVITE_link_client_fails_closed_on_anything_but_linked(reply):
    http = FakeHttp(reply)
    with pytest.raises(LinkError):
        link_call(http)
    assert len(http.requests) == 1


@pytest.mark.parametrize(
    "credentials", [{}, {"demo-attendant": None}, {"demo-attendant": "bad"}]
)
def test_P3_INVITE_link_client_never_sends_without_a_valid_credential(credentials):
    http = FakeHttp(linked())
    with pytest.raises(LinkError):
        link_call(http, credentials=credentials)
    assert http.requests == []


def test_P3_INVITE_link_client_ignores_environment_proxies(monkeypatch):
    monkeypatch.setenv("HTTP_PROXY", "http://proxy.test:3128")
    monkeypatch.setenv("http_proxy", "http://proxy.test:3128")
    http = FakeHttp(linked())
    link_call(http)
    (sent,) = http.requests
    assert sent.host == "attendant.svagrant.localhost"


def test_AUTH_04_memory_save_invitation_unknown_id_fails(env):
    """The in-memory repository must refuse an unknown id like the SQL one does."""
    workflow = env.executed()
    env.approved(workflow)
    known = env.invitation()
    unknown = replace(known, id=uuid4())
    before = deepcopy(env.repo.invitations)
    with pytest.raises(LookupError):
        with env.repo.transaction() as tx:
            tx.save_invitation(unknown)
    assert env.repo.invitations == before
    with env.repo.transaction() as tx:
        tx.save_invitation(replace(known, expires_at=known.expires_at))
    assert env.repo.invitations == before


@pytest.mark.parametrize(
    "constraint",
    ["uq_workflow_operations_workflow_operation", "other_constraint"],
)
def test_RACE_07_AUTH_12_invitation_insert_conflict_keeps_token_unconsumed(
    env, monkeypatch, constraint
):
    workflow = env.executed()
    _, token = env.approved(workflow)
    before = snapshot(env)

    class InsertFailure(Exception):
        def __init__(self):
            self.diag = SimpleNamespace(constraint_name=constraint)

    def conflicting_insert(_tx, _branch):
        raise IntegrityError("INSERT", {}, InsertFailure())

    with monkeypatch.context() as patch:
        patch.setattr(MemoryTransaction, "add_branch", conflicting_insert)
        if constraint == "uq_workflow_operations_workflow_operation":
            response = env.accept(token)
            assert response.status_code == 409
            assert response.json()["error"]["code"] == "CONFLICT"
        else:
            with pytest.raises(IntegrityError):
                env.accept(token)
    assert snapshot(env) == before
    assert env.invitation().accepted_at is None
    assert env.accept(token).status_code == 200
    assert env.invitation().accepted_at == env.data.now


# ISSUE-066: a visit is not limited to one link.


def test_CONS_09_a_new_invitation_works_after_a_link_ran_out(env):
    workflow = env.executed()
    _, old = env.approved(workflow)
    env.data.advance(timedelta(hours=23))
    env.repo.invitations = {
        key: replace(item, expires_at=env.data.now)
        for key, item in env.repo.invitations.items()
    }
    env.owner_headers = env.data.login(env.client, env.data.owner)
    env.other_headers = env.data.login(env.other_client, env.data.other)
    _, token = env.approved(workflow)
    # The attendant keeps one reference per workflow and refuses any other.
    assert len({reference for _, _, reference in env.data.links.calls}) == 1
    assert env.accept(old).status_code == 404
    assert env.accept(token).status_code == 200


def test_CONS_09_a_new_invitation_works_after_the_person_said_no(env):
    workflow = env.executed()
    _, token = env.approved(workflow)
    first = env.accept(token).json()["operation_ref"]
    declined = env.other_client.post(
        f"/api/v1/citizen/operations/{first}/decline", headers=env.other_headers
    )
    assert declined.status_code == 200, declined.text
    _, again = env.approved(workflow)
    second = env.accept(again)
    assert second.status_code == 200, second.text
    assert len({reference for _, _, reference in env.data.links.calls}) == 1
    live = env.repo.operations[UUID(second.json()["operation_ref"])]
    assert live.state == "ACTIVE"
    # The declined branch stays in the history and is not the one that is picked.
    view = env.client.get(f"/api/v1/citizen/workflows/{workflow['workflow_id']}")
    passes = [
        item
        for item in view.json()["operations"]
        if item["operation"] == ATTENDANT["operation"]
    ]
    assert [item["state"] for item in passes] == ["ACTIVE", "CANCELLED"]
    assert view.json()["state"] == "ACTIVE"
    assert env.invite(workflow).status_code == 409


# The owner's own route and stopping a sent link.


def create_own(env, workflow, *, client=None, headers=None, **changes):
    return (client or env.client).post(
        f"/api/v1/citizen/workflows/{workflow['workflow_id']}/invitations",
        json={**ATTENDANT, **changes},
        headers=headers or env.owner_headers,
    )


def test_CONS_09_the_owner_makes_an_approved_link_in_one_step(env):
    workflow = env.executed()
    made = create_own(env, workflow)
    assert made.status_code == 201, made.text
    assert made.json()["status"] == "APPROVED"
    assert made.headers["cache-control"] == "no-store"
    assert env.accept(made.json()["token"]).status_code == 200


def test_CONS_09_the_owners_link_is_refused_to_others_and_without_a_fresh_password(
    env,
):
    workflow = env.executed()
    other = create_own(
        env, workflow, client=env.other_client, headers=env.other_headers
    )
    assert other.status_code == 404
    agent = create_own(env, workflow, headers=env.data.agent_headers())
    assert agent.status_code == 401
    no_csrf = create_own(env, workflow, headers={"X-Other": "1"})
    assert no_csrf.status_code == 403
    env.data.advance(timedelta(minutes=6))
    stale = create_own(env, workflow)
    assert stale.json()["error"]["code"] == "REAUTH_REQUIRED"
    assert not env.repo.invitations and not env.data.links.calls


def test_CONS_09_the_owner_stops_a_sent_link_but_not_an_accepted_one(env):
    workflow = env.executed()
    invitation_id, token = env.approved(workflow)
    by_other = env.decide_invite(
        invitation_id,
        "REJECTED",
        client=env.other_client,
        headers=env.other_headers,
    )
    assert by_other.status_code == 404
    stopped = env.decide_invite(invitation_id, "REJECTED")
    assert stopped.status_code == 200 and stopped.json()["status"] == "REJECTED"
    refused, unknown = env.accept(token), env.accept("x" * 43)
    assert (refused.status_code, refused.json()) == (404, unknown.json())
    second_id, second = env.approved(workflow)
    assert env.accept(second).status_code == 200
    assert env.decide_invite(second_id, "REJECTED").status_code == 409


def test_CONS_09_each_grant_view_names_its_branch_after_a_second_link(env):
    workflow = env.executed()
    _, token = env.approved(workflow)
    first = env.accept(token).json()["operation_ref"]
    old = delegation(env, workflow).json()["grant_id"]
    declined = env.other_client.post(
        f"/api/v1/citizen/operations/{first}/decline", headers=env.other_headers
    )
    assert declined.status_code == 200, declined.text
    _, again = env.approved(workflow)
    second = env.accept(again).json()["operation_ref"]

    # The agent's side picks the live branch for the same operation name.
    ticket = env.other_client.post(
        "/api/v1/citizen/run-tickets",
        json={
            "purpose": ATTENDANT["operation"],
            "workflow_id": workflow["workflow_id"],
        },
        headers=env.other_headers,
    )
    assert ticket.status_code == 201, ticket.text
    requested = delegation(env, workflow)
    assert requested.status_code == 201, requested.text
    new = requested.json()["grant_id"]
    assert env.repo.grants[UUID(new)].operation_ref == UUID(second)
    seen = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}",
        headers=env.data.agent_headers(),
    ).json()
    passes = [
        item["state"]
        for item in seen["operations"]
        if item["operation"] == ATTENDANT["operation"]
    ]
    assert passes == ["ACTIVE", "CANCELLED"]

    listed = env.other_client.get("/api/v1/citizen/delegations").json()["items"]
    assert {row["grant_id"]: row["operation_ref"] for row in listed} == {
        old: first,
        new: second,
    }
    for grant_id, branch in ((old, first), (new, second)):
        read = env.other_client.get(f"/api/v1/citizen/delegations/{grant_id}")
        assert read.json()["operation_ref"] == branch
        # The owner still sees nothing of the invited person's grants.
        assert (
            env.client.get(f"/api/v1/citizen/delegations/{grant_id}").status_code == 404
        )
        agent = env.client.get(
            f"/api/v1/delegations/{grant_id}", headers=env.data.agent_headers()
        )
        assert agent.status_code == 200
        assert "operation_ref" not in agent.json()
        assert "grant_type" not in agent.json()
    owned = env.client.get("/api/v1/citizen/delegations").json()["items"]
    assert not {old, new} & {row["grant_id"] for row in owned}
