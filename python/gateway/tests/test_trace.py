"""PRIV-01 / PRIV-08: the owner's trace records calls and holds no private value."""

import json
import logging
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID, uuid4

import jwt
import pytest
from auth_support import keypair
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session
from test_alt import claims_for, verification_of
from test_execution import ExecutionFlow
from test_execution import env as env_base
from test_invitations import delegation
from test_invitations import env as invite_env

from svagrant_gateway.audit import chain
from svagrant_gateway.db.models import Base
from svagrant_gateway.registry import Registry
from svagrant_gateway.registry.models import ReceiptPublicJwk
from svagrant_gateway.trace import CallRecord, SqlCallRepository, store
from svagrant_gateway.trace.fields import flatten, summarize, unflatten

__all__ = ["env_base", "invite_env"]
PASS = "issue_attendant_pass"

ROOT = Path(__file__).resolve().parents[3]
WORDS = frozenset({"ACTIVE", "book_appointment"})
CLAIMS = frozenset({"full_name"})


class MemoryCalls:
    def __init__(self) -> None:
        self.rows: list[CallRecord] = []
        self.fail = False

    def add(self, record: CallRecord) -> None:
        if self.fail:
            raise RuntimeError("TEST_PRIVATE_database")
        from dataclasses import replace
        from uuid import uuid4

        self.rows.append(replace(record, id=uuid4()))

    def calls(self, workflow_id: UUID) -> list[CallRecord]:
        return [row for row in self.rows if row.workflow_id == workflow_id]

    def truncated(self, workflow_id: UUID) -> bool:
        return False


@pytest.fixture
def env(env_base: ExecutionFlow):
    env_base.client.app.state.call_repository = MemoryCalls()
    return env_base


def markers() -> list[str]:
    data = json.loads((ROOT / "fixtures/identities.test.json").read_text("utf-8"))

    def strings(value):
        if isinstance(value, dict):
            return [s for item in value.values() for s in strings(item)]
        if isinstance(value, list):
            return [s for item in value for s in strings(item)]
        return [value] if isinstance(value, str) and len(value) > 3 else []

    return strings(data)


def trace(env: ExecutionFlow, workflow: dict):
    return env.client.get(f"/api/v1/citizen/workflows/{workflow['workflow_id']}/trace")


def test_PRIV_01_no_marker_survives_the_allow_list_under_any_name() -> None:
    found = markers()
    assert found
    names = (
        "status state code operation service_id workflow_id request_id expires_at "
        "intent_version requested_claims approved_claims operations items error "
        "nonce token proof ticket pass_code department slot reason"
    ).split()
    for marker in found:
        body = {name: marker for name in names} | {marker: marker}
        body["approved_claims"] = [marker, "full_name"]
        body["operations"] = [{"state": marker, marker: marker}]
        kept = summarize(body, WORDS, CLAIMS)
        assert marker not in json.dumps(kept)
        assert marker not in json.dumps(flatten(kept))
    hidden = summarize({"nonce": "n", "slot": "s", "ticket": "7Q2F"}, WORDS, CLAIMS)
    assert hidden == {"other_field": None}


def test_PRIV_01_stored_rows_rebuild_the_same_summary() -> None:
    kept = summarize(
        {
            "state": "ACTIVE",
            "intent_version": 2,
            "requested_claims": ["full_name"],
            "operations": [{"state": "ACTIVE"}, {"state": "ACTIVE"}],
            "approved_claims": [],
            "nonce": "secret",
        },
        WORDS,
        CLAIMS,
    )
    assert unflatten(flatten(kept)) == kept


def test_PRIV_08_the_owner_sees_each_call_including_refused_ones(env) -> None:
    workflow, _, _ = env.prepared()
    assert env.execute(workflow).status_code == 200
    assert env.execute(workflow).status_code == 409
    response = trace(env, workflow)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert body["state"] == "COMPLETED"
    calls = body["calls"]
    assert {call["from"] for call in calls} == {
        "agent",
        "wallet",
        "hospital",
        "citizen",
    }
    refused = calls[-1]
    assert (refused["name"], refused["status"], refused["code"]) == (
        "execute_operation",
        409,
        "GRANT_CONSUMED",
    )
    assert refused["route"] == "POST /api/v1/operations/execute"
    assert refused["rule"].startswith("The policy allows one execution")
    assert refused["policy_lines"] and refused["sent"]["workflow_id"]
    claimed = next(c for c in calls if c["name"] == "decide_consent")
    assert claimed["sent"]["approved_claims"]
    assert "nonce" not in json.dumps(calls)
    for marker in markers():
        assert marker not in response.text
    assert [r["result"] for r in body["receipts"]] == ["VERIFIED"]
    assert {row["event_type"] for row in body["audit"]} >= {"OPERATION_EXECUTED"}


def test_PRIV_08_other_callers_are_not_recorded_and_cannot_read(env) -> None:
    workflow, _ = env.consent()
    store = env.client.app.state.call_repository
    before = len(store.rows)
    url = f"/api/v1/workflows/{workflow['workflow_id']}"
    other_agent = env.client.get(url, headers=env.data.agent_headers(other=True))
    assert other_agent.status_code == 404
    assert env.client.get(url).status_code == 401
    cancel = f"/api/v1/citizen/workflows/{workflow['workflow_id']}/cancel"
    env.client.cookies.clear()
    other = env.data.login(env.client, env.data.other)
    assert env.client.post(cancel, json={}, headers=other).status_code == 404
    assert len(store.rows) == before
    assert trace(env, workflow).status_code == 404
    env.client.cookies.clear()
    agent = env.client.get(
        f"/api/v1/citizen/workflows/{workflow['workflow_id']}/trace",
        headers=env.data.agent_headers(),
    )
    assert agent.status_code == 401


def test_PRIV_01_a_failed_record_never_fails_the_call(env, caplog) -> None:
    caplog.set_level(logging.DEBUG)
    env.client.app.state.call_repository.fail = True
    workflow, _ = env.consent()
    assert workflow["workflow_id"]
    assert "call record was not stored" in caplog.text
    assert "TEST_PRIVATE_database" not in caplog.text


def test_PRIV_01_the_database_store_caps_calls_and_skips_repeated_reads() -> None:
    engine = create_engine("sqlite://")
    tables = Base.metadata.tables
    tables["call_records"].create(engine)
    tables["call_record_fields"].create(engine)
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE workflows (id CHAR(32))")
    calls = SqlCallRepository(engine)
    workflow = uuid4()

    def one(route: str, state: str) -> CallRecord:
        return CallRecord(
            workflow,
            datetime.now(UTC),
            "agent",
            "get_workflow",
            route,
            200,
            None,
            {},
            {"state": state, "operations": [{"intent_version": 1}]},
            None,
            ((2, 4),),
        )

    calls.add(one("GET /x", "ACTIVE"))
    calls.add(one("GET /x", "ACTIVE"))
    calls.add(one("GET /x", "COMPLETED"))
    stored = calls.calls(workflow)
    assert [item.received["state"] for item in stored] == ["ACTIVE", "COMPLETED"]
    assert stored[0].received["operations"] == [{"intent_version": 1}]
    assert stored[0].policy_lines == ((2, 4),)
    for _ in range(store.MAX_CALLS):
        calls.add(one("POST /x", "ACTIVE"))
    assert len(calls.calls(workflow)) == store.MAX_CALLS
    engine.dispose()


def test_PRIV_01_an_audit_row_can_be_rehashed_from_its_public_form() -> None:
    from datetime import UTC, datetime
    from uuid import uuid4

    from svagrant_gateway.audit import EventType
    from svagrant_gateway.audit.events import event

    row = event(EventType.WORKFLOW_CREATED, workflow_id=uuid4())
    row.id, row.occurred_at = uuid4(), datetime.now(UTC)
    row.chain_seq, row.prev_sha256 = 1, chain.GENESIS
    row.row_sha256 = chain.row_hash(row.prev_sha256, row)
    public = chain.public_row(row)
    line = "|".join(
        ["v1"]
        + ["" if public[n] is None else str(public[n]) for n in chain.CANONICAL_FIELDS]
    )
    assert chain.link_hash(public["prev_sha256"], line) == public["row_sha256"]


def test_PRIV_08_the_owners_trace_holds_nothing_of_the_invited_person(
    invite_env,
) -> None:
    """story.md 25.14: the other person's consent history is not the owner's."""
    env = invite_env
    store = env.client.app.state.call_repository = MemoryCalls()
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
    owner, tara = str(env.data.owner.user_id), str(env.data.other.user_id)
    _, token = env.approved(workflow)
    branch = env.accept(token).json()["operation_ref"]
    grant = delegation(env, workflow).json()["grant_id"]
    asked = env.other_client.post(
        f"/api/v1/citizen/delegations/{grant}/approve", headers=env.other_headers
    )
    assert asked.status_code == 200, asked.text
    tara_wallet = str(env.data.other.wallet_account)
    consents = []
    for decision, claims in (("REJECTED", []), ("APPROVED", None)):
        consent = env.request(workflow_id, operation=PASS).json()
        consents.append(consent["request_id"])
        done = env.decide(
            consent["request_id"],
            wallet_account_ref=tara_wallet,
            decision=decision,
            approved_claims=consent["requested_claims"] if claims is None else claims,
        )
        assert done.status_code == 200, done.text
        assert env.client.get(
            f"/api/v1/consents/{consent['request_id']}",
            headers=env.data.agent_headers(),
        ).is_success
    verification = verification_of(env, {"request_id": consents[1]})
    claims = claims_for(
        env,
        workflow,
        {"request_id": consents[1]},
        method="sd_jwt_demo",
        level="credential_demo",
        iss="demo-attendant",
        operation=PASS,
    )
    signed = jwt.encode(
        claims, key, algorithm="ES256", headers={"typ": "svagrant-receipt+jwt"}
    )
    received = env.receipt(claims, service="attendant", token=signed)
    assert received.status_code == 200, received.text
    approved = env.approve(branch, client=env.other_client, headers=env.other_headers)
    assert approved.status_code == 200, approved.text
    done = env.execute(workflow, operation=PASS)
    assert done.json()["state"] == "SUCCEEDED", done.text
    env.other_client.get(f"/api/v1/citizen/workflows/{workflow_id}")
    env.client.get(f"/api/v1/workflows/{workflow_id}", headers=env.data.agent_headers())

    response = trace(env, workflow)
    assert response.status_code == 200, response.text
    body = response.json()
    hidden = [
        tara,
        branch,
        grant,
        *consents,
        str(verification.id),
        claims["jti"],
        claims["service_subject_ref"],
        claims["challenge_ref"],
        done.json()["execution_id"],
    ]
    # Each was really recorded or audited, so its absence is the filter's doing.
    assert tara in repr(store.rows) and branch in repr(store.rows)
    for ref in hidden:
        assert ref not in response.text, hidden.index(ref)
    assert "attendant" not in {call["from"] for call in body["calls"]}
    # Meera decided once each; Tara's two decisions and her grant are not there.
    calls = [call["name"] for call in body["calls"]]
    assert calls.count("decide_consent") == calls.count("approve_delegation") == 1
    assert {row["subject_ref"] for row in body["audit"]} <= {None, owner}
    assert [r["iss"] for r in body["receipts"]] == ["demo-hospital"]
    # The owner keeps their own part.
    names = [call["name"] for call in body["calls"]]
    assert "execute_operation" in names and "create_invitation" in names
    events = {row["event_type"] for row in body["audit"]}
    assert {"INVITATION_APPROVED", "OPERATION_EXECUTED"} <= events
    assert "INVITATION_ACCEPTED" not in events


def test_PRIV_08_the_invited_person_cannot_read_the_trace(invite_env) -> None:
    env = invite_env
    env.client.app.state.call_repository = MemoryCalls()
    workflow = env.executed()
    _, token = env.approved(workflow)
    assert env.accept(token).status_code == 200
    path = f"/api/v1/citizen/workflows/{workflow['workflow_id']}/trace"
    assert env.other_client.get(path).status_code == 404
    assert env.client.get(path).status_code == 200


def store_of(engine):
    tables = Base.metadata.tables
    tables["call_records"].create(engine)
    tables["call_record_fields"].create(engine)
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE workflows (id CHAR(32))")
    return SqlCallRepository(engine)


def call_of(workflow: UUID, route: str, number: int, source="agent") -> CallRecord:
    return CallRecord(
        workflow,
        datetime(2026, 1, 1, tzinfo=UTC) + timedelta(seconds=number),
        source,
        "get_workflow",
        route,
        200,
        None,
        {},
        {"intent_version": number},
        None,
        (),
    )


def test_PRIV_01_the_store_keeps_the_newest_calls_and_says_so() -> None:
    engine = create_engine("sqlite://")
    calls = store_of(engine)
    workflow = uuid4()
    for number in range(store.MAX_CALLS):
        calls.add(call_of(workflow, "POST /x", number))
    assert not calls.truncated(workflow)
    for number in range(store.MAX_CALLS, store.MAX_CALLS + 3):
        calls.add(call_of(workflow, "POST /x", number))
    assert calls.truncated(workflow)
    kept = [item.received["intent_version"] for item in calls.calls(workflow)]
    assert kept == list(range(3, store.MAX_CALLS + 3))
    with engine.connect() as connection:
        rows = connection.exec_driver_sql("SELECT count(*) FROM call_records").scalar()
        fields = connection.exec_driver_sql(
            "SELECT count(*) FROM call_record_fields"
        ).scalar()
    # Dropped calls leave with their values.
    assert rows == store.MAX_CALLS + 1
    assert fields == 2 * rows
    engine.dispose()


def test_PRIV_01_a_repeated_read_takes_no_lock_and_reads_only_its_like() -> None:
    engine = create_engine("sqlite://")
    calls = store_of(engine)
    workflow = uuid4()
    calls.add(call_of(workflow, "GET /x", 1))
    seen: list = []

    def watch(state) -> None:
        if state.is_select:
            seen.append(state.statement)

    event.listen(Session, "do_orm_execute", watch)
    try:
        calls.add(call_of(workflow, "GET /x", 1))
    finally:
        event.remove(Session, "do_orm_execute", watch)
    assert [s for s in seen if s._for_update_arg is not None] == []
    compared = str(seen[0].whereclause)
    assert "call_records.route" in compared and "call_records.source" in compared
    assert len(calls.calls(workflow)) == 1
    engine.dispose()


def test_PRIV_01_the_trace_says_when_calls_are_gone(env) -> None:
    workflow, _, _ = env.prepared()
    assert trace(env, workflow).json()["truncated"] is False
    env.client.app.state.call_repository.truncated = lambda workflow_id: True
    assert trace(env, workflow).json()["truncated"] is True
