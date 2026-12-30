"""Cancelling a booked visit: the person alone, hospital first, attendant last."""

import json
from dataclasses import replace
from datetime import timedelta
from uuid import uuid4

import pytest
from execution_support import MemoryExecutionTransaction
from test_invitations import InviteFlow, StubLinks, delegation, snapshot
from test_invitations import env as env
from test_practice_intent import Recording
from test_verifier_client import ROOT, TOKEN, FakeHttp, Reply

from svagrant_gateway.audit import EventType
from svagrant_gateway.delegation.records import GrantRecord
from svagrant_gateway.execution.client import Failure, Unknown
from svagrant_gateway.execution.records import ExecutionRecord
from svagrant_gateway.invitations import HttpLinkClient, LinkError, VisitPassed
from svagrant_gateway.registry import load_registry

PASS_CODE = "K7Q2"


class Visits(StubLinks):
    """The hospital and attendant calls a cancel makes, in order."""

    def __init__(self, repository) -> None:
        super().__init__()
        self.repository = repository
        self.log: list[tuple[str, str, object, bool]] = []
        self.hospital_error: Exception | None = None
        self.attendant_error: Exception | None = None

    def _note(self, step, service, workflow_id) -> None:
        recorded = any(
            getattr(row, "cancelled_at", None)
            for row in self.repository.execution_rows.values()
        )
        self.log.append((step, service.service_id, workflow_id, recorded))

    def cancel_visit(self, service, workflow_id) -> None:
        self._note("hospital", service, workflow_id)
        if self.hospital_error:
            raise self.hospital_error

    def revoke(self, service, workflow_id) -> None:
        self._note("attendant", service, workflow_id)
        if self.attendant_error:
            raise self.attendant_error


@pytest.fixture
def flow(env: InviteFlow) -> InviteFlow:
    env.visits = Visits(env.repo)
    env.client.app.state.link_client = env.visits
    return env


def cancel(flow, workflow, *, client=None, headers=None):
    return (client or flow.client).post(
        f"/api/v1/citizen/workflows/{workflow['workflow_id']}/visit/cancel",
        json={},
        headers=flow.owner_headers if headers is None else headers,
    )


def invited(flow) -> tuple[dict, object]:
    """A booked visit with an accepted invitation; the branch is only planned."""
    workflow = flow.executed()
    _, token = flow.approved(workflow)
    accepted = flow.accept(token)
    assert accepted.status_code == 200, accepted.text
    branch_id = next(
        ref
        for ref, item in flow.repo.operations.items()
        if str(ref) == accepted.json()["operation_ref"]
    )
    return workflow, branch_id


def pass_branch(flow, state: str, execution_state: str | None) -> tuple[dict, object]:
    """The invited branch put where a pass booking would have put it."""
    workflow, branch_id = invited(flow)
    flow.repo.operations[branch_id] = replace(
        flow.repo.operations[branch_id], state=state
    )
    if execution_state:
        branch = flow.repo.operations[branch_id]
        grant = GrantRecord(
            uuid4(),
            branch.subject_ref,
            uuid4(),
            branch.workflow_id,
            branch.id,
            branch.participant_id,
            branch.service_id,
            branch.operation,
            "attendant_registration",
            "OPERATION_AUTHORIZATION",
            "1.0.0",
            1,
            1,
            "CONSUMED",
            flow.data.now,
            flow.data.now + timedelta(minutes=15),
        )
        flow.repo.grants[grant.id] = grant
        done = execution_state == "SUCCEEDED"
        row = ExecutionRecord(
            uuid4(),
            branch.id,
            grant.id,
            uuid4(),
            uuid4(),
            execution_state,
            flow.data.now,
            uuid4() if done else None,
            PASS_CODE if done else None,
        )
        flow.repo.execution_rows[row.id] = row
    return workflow, branch_id


def view(flow, workflow, *, client=None) -> dict:
    return (
        (client or flow.client)
        .get(f"/api/v1/citizen/workflows/{workflow['workflow_id']}")
        .json()
    )


def states(shown: dict) -> dict:
    return {item["operation"]: item["state"] for item in shown["operations"]}


def bookings(client) -> list[dict]:
    return client.get("/api/v1/citizen/bookings").json()["items"]


def cancelled_events(flow) -> list:
    return [
        row
        for row in flow.repo.audit_events
        if row.event_type == EventType.VISIT_CANCELLED.value
    ]


def agent_view(flow, workflow) -> dict:
    return flow.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}",
        headers=flow.data.agent_headers(),
    ).json()


def test_AUTH_08_cancel_ends_the_visit_and_the_pass(flow):
    workflow, _ = pass_branch(flow, "COMPLETED", "SUCCEEDED")
    assert bookings(flow.other_client)[0]["pass_code"] == PASS_CODE
    before = agent_view(flow, workflow)

    response = cancel(flow, workflow)

    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    assert states(response.json()) == {
        "book_appointment": "CANCELLED",
        "issue_attendant_pass": "CANCELLED",
    }
    assert response.json()["state"] == "CANCELLED"
    # Both services before the record, so a recorded cancel means all has ended.
    assert [(step, recorded) for step, _, _, recorded in flow.visits.log] == [
        ("hospital", False),
        ("attendant", False),
    ]
    assert [service for _, service, _, _ in flow.visits.log] == [
        "demo-hospital",
        "demo-attendant",
    ]
    for client in (flow.client, flow.other_client):
        (booking,) = bookings(client)
        assert booking["cancelled_at"] is not None
        assert booking["pass_code"] is None
    theirs = view(flow, workflow, client=flow.other_client)
    assert states(theirs) == {"issue_attendant_pass": "CANCELLED"}
    assert agent_view(flow, workflow) == before
    trace = flow.client.get(
        f"/api/v1/citizen/workflows/{workflow['workflow_id']}/trace"
    ).json()
    assert trace["state"] == "CANCELLED"
    (event,) = cancelled_events(flow)
    assert event.subject_ref == flow.data.owner.user_id
    assert event.agent_ref is None


def test_AUTH_08_bookings_of_a_live_visit_have_no_cancel_time(flow):
    flow.executed()
    assert bookings(flow.client)[0]["cancelled_at"] is None


def test_AUTH_08_only_the_owner_cancels(flow):
    workflow, _ = invited(flow)
    unknown = cancel(flow, {"workflow_id": str(uuid4())})
    refused = [
        cancel(flow, workflow, client=flow.other_client, headers=flow.other_headers),
        cancel(flow, workflow, client=flow.third_client, headers=flow.third_headers),
    ]
    assert unknown.status_code == 404
    for response in refused:
        assert response.status_code == 404
        assert response.json() == unknown.json()
    for headers in ({}, flow.data.agent_headers()):
        response = cancel(flow, workflow, client=flow.anonymous, headers=headers)
        assert response.status_code == 401
    assert cancel(flow, workflow, headers={}).status_code == 403
    assert flow.visits.log == [] and cancelled_events(flow) == []


def test_AUTH_08_an_old_password_is_refused(flow):
    workflow = flow.executed()
    flow.data.advance(timedelta(minutes=5, seconds=1))
    response = cancel(flow, workflow)
    assert response.json()["error"]["code"] == "REAUTH_REQUIRED"
    assert flow.visits.log == []


def test_AUTH_08_before_a_booking_there_is_nothing_to_cancel_here(flow):
    workflow, _, _ = flow.prepared()
    response = cancel(flow, workflow)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert flow.visits.log == []


@pytest.mark.parametrize("outcome", ["FAILED", "UNKNOWN"])
def test_AUTH_08_a_booking_that_did_not_succeed_is_not_cancelled(flow, outcome):
    workflow, _, _ = flow.prepared()
    flow.data.service.result = (
        Failure(status="FAILED", code="SLOT_UNAVAILABLE")
        if outcome == "FAILED"
        else Unknown()
    )
    assert flow.execute(workflow).json()["state"] == outcome
    response = cancel(flow, workflow)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert flow.visits.log == [] and cancelled_events(flow) == []
    assert bookings(flow.client)[0]["cancelled_at"] is None


def test_AUTH_08_cancel_twice_is_one_event(flow):
    workflow = flow.executed()
    first = cancel(flow, workflow)
    again = cancel(flow, workflow)
    assert first.status_code == again.status_code == 200
    assert again.json() == first.json()
    assert len(cancelled_events(flow)) == 1


@pytest.mark.parametrize(
    "error,status,code",
    [(LinkError(), 500, "INTERNAL_ERROR"), (VisitPassed(), 409, "CONFLICT")],
)
def test_AUTH_08_a_refusing_hospital_leaves_the_record_alone(flow, error, status, code):
    workflow, _ = pass_branch(flow, "COMPLETED", "SUCCEEDED")
    flow.visits.hospital_error = error
    response = cancel(flow, workflow)
    assert response.status_code == status
    assert response.json()["error"]["code"] == code
    assert cancelled_events(flow) == []
    assert states(view(flow, workflow))["book_appointment"] == "COMPLETED"
    assert bookings(flow.other_client)[0]["pass_code"] == PASS_CODE
    assert [step for step, *_ in flow.visits.log] == ["hospital"]

    flow.visits.hospital_error = None
    assert cancel(flow, workflow).status_code == 200
    assert len(cancelled_events(flow)) == 1


def unfinished(flow, workflow) -> None:
    """Nothing of a cancel is recorded, so the person still has reason to finish it."""
    assert cancelled_events(flow) == []
    assert states(view(flow, workflow))["book_appointment"] == "COMPLETED"
    assert bookings(flow.client)[0]["cancelled_at"] is None
    assert view(flow, workflow)["invitation"]["status"] == "APPROVED"


def test_AUTH_08_an_attendant_that_is_down_leaves_nothing_recorded(flow):
    workflow = flow.executed()
    _, token = flow.approved(workflow)
    flow.visits.attendant_error = LinkError()
    response = cancel(flow, workflow)
    assert response.status_code == 500
    assert response.json()["error"]["code"] == "INTERNAL_ERROR"
    unfinished(flow, workflow)
    flow.visits.attendant_error = None
    assert cancel(flow, workflow).status_code == 200
    assert [step for step, *_ in flow.visits.log] == [
        "hospital",
        "attendant",
        "hospital",
        "attendant",
    ]
    assert len(cancelled_events(flow)) == 1
    assert flow.accept(token).status_code == 404


def test_AUTH_08_a_record_that_fails_comes_after_the_revoke_and_is_finished_again(
    flow, monkeypatch
):
    workflow = flow.executed()
    flow.approved(workflow)

    def broken(self, ref, now):
        raise RuntimeError("storage down")

    with monkeypatch.context() as patch:
        patch.setattr(MemoryExecutionTransaction, "cancel_execution", broken)
        with pytest.raises(RuntimeError):
            cancel(flow, workflow)
    # The pass was already stopped: none can be issued while the record is missing.
    assert [step for step, *_ in flow.visits.log] == ["hospital", "attendant"]
    unfinished(flow, workflow)
    assert cancel(flow, workflow).status_code == 200
    assert len(cancelled_events(flow)) == 1
    assert view(flow, workflow)["invitation"]["status"] == "REJECTED"


def test_AUTH_08_cancel_works_after_the_workflow_has_ended(flow):
    workflow = flow.executed()
    flow.data.advance(timedelta(hours=25))
    flow.owner_headers = flow.data.login(flow.client, flow.data.owner)
    response = cancel(flow, workflow)
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "CANCELLED"


def test_AUTH_08_a_pass_on_its_way_stays_open_and_never_shows_a_code(flow):
    workflow, branch_id = pass_branch(flow, "EXECUTING", "IN_PROGRESS")
    assert cancel(flow, workflow).status_code == 200
    assert flow.repo.operations[branch_id].state == "EXECUTING"
    assert "attendant" in [step for step, *_ in flow.visits.log]
    # The attendant had issued it just before the revoke; the answer arrives now.
    row = next(
        item
        for item in flow.repo.execution_rows.values()
        if item.operation_ref == branch_id
    )
    flow.repo.execution_rows[row.id] = replace(
        row, state="SUCCEEDED", service_result_ref=uuid4(), pass_code=PASS_CODE
    )
    flow.repo.operations[branch_id] = replace(
        flow.repo.operations[branch_id], state="COMPLETED"
    )
    theirs = view(flow, workflow, client=flow.other_client)
    assert states(theirs) == {"issue_attendant_pass": "CANCELLED"}
    assert bookings(flow.other_client)[0]["pass_code"] is None


def test_AUTH_08_no_run_ticket_for_a_pass_still_open(flow):
    workflow, _ = pass_branch(flow, "EXECUTING", None)

    def ticket():
        return flow.other_client.post(
            "/api/v1/citizen/run-tickets",
            json={
                "purpose": "issue_attendant_pass",
                "workflow_id": workflow["workflow_id"],
            },
            headers=flow.other_headers,
        )

    assert ticket().status_code == 201
    assert cancel(flow, workflow).status_code == 200
    assert ticket().status_code == 404


def test_AUTH_08_the_form_can_be_read_but_not_written(flow):
    workflow = flow.executed()
    flow.client.app.state.intent_input_client = Recording(flow.data.now)
    path = f"/api/v1/citizen/workflows/{workflow['workflow_id']}/intent-input"
    # The stored state is still ACTIVE: an invitee's branch may follow a booking.
    flow.repo.workflows.update(
        {
            key: replace(item, state="ACTIVE")
            for key, item in flow.repo.workflows.items()
        }
    )
    assert cancel(flow, workflow).status_code == 200

    def ask(mode):
        return flow.client.post(
            path,
            json={"operation": "book_appointment", "mode": mode},
            headers=flow.owner_headers,
        )

    assert ask("write").status_code == 409
    assert ask("read").status_code == 200


def test_AUTH_08_a_released_approval_no_longer_executes(flow):
    workflow = flow.executed()
    assert cancel(flow, workflow).status_code == 200
    # As a booking that the service refused would leave things.
    for key, item in list(flow.repo.operations.items()):
        flow.repo.operations[key] = replace(item, state="READY_FOR_EXECUTION")
    for key, item in list(flow.repo.grants.items()):
        flow.repo.grants[key] = replace(item, state="ACTIVE", execution_count=0)
    response = flow.execute(workflow)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert len(flow.data.service.calls) == 1


def test_AUTH_08_nobody_can_be_invited_afterwards(flow):
    workflow = flow.executed()
    assert cancel(flow, workflow).status_code == 200
    assert flow.invite(workflow).status_code == 409
    owner = flow.client.post(
        f"/api/v1/citizen/workflows/{workflow['workflow_id']}/invitations",
        json={"service_id": "demo-attendant", "operation": "issue_attendant_pass"},
        headers=flow.owner_headers,
    )
    assert owner.status_code == 409
    assert flow.repo.invitations == {}


def test_AUTH_08_an_unused_link_is_dead(flow):
    workflow = flow.executed()
    _, token = flow.approved(workflow)
    assert cancel(flow, workflow).status_code == 200
    assert flow.accept(token).status_code == 404
    assert view(flow, workflow)["invitation"]["status"] == "REJECTED"


def test_AUTH_08_a_waiting_invitation_cannot_be_approved(flow):
    workflow = flow.executed()
    invitation_id = flow.invite(workflow).json()["invitation_id"]
    assert cancel(flow, workflow).status_code == 200
    assert flow.decide_invite(invitation_id).status_code == 409
    assert flow.data.links.calls == [] and flow.visits.calls == []


def revive(flow) -> None:
    """An invitation made while the cancel waited for the workflow: still live."""
    for ref, item in list(flow.repo.invitations.items()):
        flow.repo.invitations[ref] = replace(item, revoked_at=None)


def test_AUTH_08_a_live_link_left_after_a_cancel_cannot_be_approved(flow):
    workflow = flow.executed()
    invitation_id = flow.invite(workflow).json()["invitation_id"]
    assert cancel(flow, workflow).status_code == 200
    revive(flow)
    before = snapshot(flow)
    response = flow.decide_invite(invitation_id)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert "token" not in response.json()
    assert flow.visits.calls == []
    assert snapshot(flow) == before
    stopped = flow.decide_invite(invitation_id, "REJECTED")
    assert stopped.status_code == 200, stopped.text
    assert flow.invitation().revoked_at is not None


def test_AUTH_08_a_cancel_during_the_link_call_refuses_the_approval(flow):
    workflow = flow.executed()
    invitation_id = flow.invite(workflow).json()["invitation_id"]
    after = []

    def link(service, workflow_id, reference) -> None:
        assert cancel(flow, workflow).status_code == 200
        revive(flow)
        after.append(snapshot(flow))

    flow.visits.link = link
    response = flow.decide_invite(invitation_id)
    assert response.status_code == 409
    assert "token" not in response.json()
    assert flow.invitation().token_sha256 is None
    assert [snapshot(flow)] == after


def test_AUTH_08_a_live_link_left_after_a_cancel_cannot_be_accepted(flow):
    workflow = flow.executed()
    _, token = flow.approved(workflow)
    assert cancel(flow, workflow).status_code == 200
    revive(flow)
    before = snapshot(flow)
    response = flow.accept(token)
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "NOT_FOUND"
    assert snapshot(flow) == before


def test_AUTH_08_an_unfinished_invited_branch_is_cancelled_with_its_grants(flow):
    workflow, branch_id = invited(flow)
    requested = delegation(flow, workflow)
    assert requested.status_code == 201, requested.text
    approved = flow.other_client.post(
        f"/api/v1/citizen/delegations/{requested.json()['grant_id']}/approve",
        headers=flow.other_headers,
    )
    assert approved.status_code == 200, approved.text
    assert cancel(flow, workflow).status_code == 200
    assert flow.repo.operations[branch_id].state == "CANCELLED"
    states_of = [
        item.state
        for item in flow.repo.grants.values()
        if item.operation_ref == branch_id
    ]
    assert states_of == ["REVOKED"]


def reply(body: dict, status: int = 200) -> Reply:
    return Reply(status, json.dumps(body).encode(), {})


def client_call(method: str, service_id: str, *replies):
    http = FakeHttp(*replies)
    client = HttpLinkClient({service_id: TOKEN}, [http])
    service = load_registry(ROOT / "registry/services").private(service_id)
    workflow_id = uuid4()
    getattr(client, method)(service, workflow_id)
    return http, workflow_id


@pytest.mark.parametrize(
    "method,service_id,path,body",
    [
        ("cancel_visit", "demo-hospital", "/visits/cancel", {"status": "CANCELLED"}),
        ("revoke", "demo-attendant", "/appointments/revoke", {"revoked": True}),
    ],
)
def test_PRIV_10_a_cancel_sends_the_workflow_only(method, service_id, path, body):
    http, workflow_id = client_call(method, service_id, reply(body))
    (sent,) = http.requests
    assert sent.full_url.endswith(path)
    assert sent.get_method() == "POST"
    assert sent.get_header("Authorization") == "Bearer " + TOKEN
    assert json.loads(sent.data) == {"workflow_id": str(workflow_id)}


@pytest.mark.parametrize(
    "method,service_id,answer,error",
    [
        ("cancel_visit", "demo-hospital", reply({"status": "BOOKED"}), LinkError),
        ("cancel_visit", "demo-hospital", reply({}, 404), LinkError),
        ("cancel_visit", "demo-hospital", reply({}, 409), VisitPassed),
        ("revoke", "demo-attendant", reply({"revoked": False}), LinkError),
        ("revoke", "demo-attendant", OSError("down"), LinkError),
    ],
)
def test_AUTH_08_cancel_calls_fail_closed(method, service_id, answer, error):
    with pytest.raises(error):
        client_call(method, service_id, answer)
