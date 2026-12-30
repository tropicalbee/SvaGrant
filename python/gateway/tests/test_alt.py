"""P3-ALT: assisted manual registration, a separately labelled alternative method.

Real routes, rules, policy and engine run; only persistence and the verifier are
test adapters. The credential path (sd_jwt_demo, credential_demo) is covered in
test_execution.py and stays unchanged.
"""

import json
from copy import deepcopy
from dataclasses import replace
from datetime import timedelta
from types import MappingProxyType
from uuid import uuid4

import jwt
import pytest
from privacy_support import assert_no_markers
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from test_execution import ExecutionFlow
from test_execution import env as env
from test_schema import offline_sql

from svagrant_gateway.audit import EventType, chain, record
from svagrant_gateway.db.models import AuditEvent
from svagrant_gateway.policy import PolicyEngine

ALTERNATIVE = "assisted_manual_registration"
POLICY_KEY = ("demo-hospital", "book_appointment", "1.0.0")


def choose(env: ExecutionFlow, request_id: str, method: str = ALTERNATIVE, **kw):
    return env.client.post(
        f"/api/v1/citizen/consents/{request_id}/method",
        json={"method": method},
        **({"headers": env.owner_headers} | kw),
    )


def assisted(env: ExecutionFlow) -> tuple[dict, dict]:
    workflow, consent = env.consent()
    response = choose(env, consent["request_id"])
    assert response.status_code == 200, response.text
    return workflow, consent


def claims_for(
    env: ExecutionFlow,
    workflow: dict,
    consent: dict,
    method: str = "assisted_manual",
    level: str = "assisted_unverified",
    **changes,
) -> dict:
    stored = env.stored(consent["request_id"])
    verification = next(
        v
        for v in env.data.repository.verifications.values()
        if v.consent_request_id == stored.id
    )
    return {
        "iss": "demo-hospital",
        "aud": "svagrant-gateway",
        "jti": str(uuid4()),
        "iat": int(env.data.now.timestamp()),
        "exp": int(env.data.now.timestamp()) + 300,
        "workflow_id": workflow["workflow_id"],
        "consent_request_id": consent["request_id"],
        "verification_request_id": str(verification.id),
        "challenge_ref": str(stored.verifier_challenge_ref),
        "operation": "book_appointment",
        "service_subject_ref": str(uuid4()),
        "policy_version": "1.0.0",
        "verification_method": method,
        "assurance_level": level,
        "result": "VERIFIED",
    } | changes


def drop_alternatives(env: ExecutionFlow) -> None:
    state = env.client.app.state
    policy = state.policies[POLICY_KEY].model_copy(update={"alternatives": ()})
    state.policies = MappingProxyType({**state.policies, POLICY_KEY: policy})


def error_code(response) -> str:
    return response.json()["error"]["code"]


def events(env: ExecutionFlow) -> list[str]:
    return [str(row.event_type) for row in env.data.repository.audit_events]


def verification_of(env: ExecutionFlow, consent: dict):
    return next(
        v
        for v in env.data.repository.verifications.values()
        if str(v.consent_request_id) == consent["request_id"]
    )


# Choice


def test_P3_ALT_choice_by_the_subject_starts_an_assisted_request(env) -> None:
    workflow, consent = env.consent()
    response = choose(env, consent["request_id"])
    assert response.status_code == 200
    body = response.json()
    assert body["verification_method"] == "assisted_manual"
    assert body["assurance_level"] == "assisted_unverified"
    assert body["status"] == "APPROVED"
    verification = verification_of(env, consent)
    assert verification.verification_method == "assisted_manual"
    assert verification.state == "AWAITING_PRESENTATION"
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_VERIFICATION"
    service, request = env.data.verifier.calls[-1]
    assert service.service_id == "demo-hospital"
    assert request.verification_method == "assisted_manual"
    assert request.consent_request_id == env.stored(consent["request_id"]).id
    assert events(env).count("VERIFICATION_METHOD_CHOSEN") == 1
    # No wallet event exists: SvaGrant disclosed no claim.
    assert env.data.repository.events == []


def test_P3_ALT_a_method_the_policy_does_not_list_is_policy_denied(env) -> None:
    _, consent = env.consent()
    for method in ("otp_sms", "assisted_manual", "sd_jwt_demo"):
        response = choose(env, consent["request_id"], method)
        assert response.status_code == 403, method
        assert error_code(response) == "POLICY_DENIED"
    assert verification_of(env, consent).verification_method == "sd_jwt_demo"
    assert env.stored(consent["request_id"]).state == "PENDING"
    assert env.data.verifier.calls == []


def test_P3_ALT_a_policy_without_the_alternative_refuses_the_choice(env) -> None:
    _, consent = env.consent()
    drop_alternatives(env)
    response = choose(env, consent["request_id"])
    assert error_code(response) == "POLICY_DENIED"
    assert env.data.verifier.calls == []


def test_P3_ALT_an_agent_cannot_choose_the_method(env) -> None:
    _, consent = env.consent()
    url = f"/api/v1/citizen/consents/{consent['request_id']}/method"
    body = {"method": ALTERNATIVE}
    bare = env.client.post(url, json=body, headers=env.data.agent_headers())
    assert bare.status_code == 401
    # Even with a valid citizen cookie, an agent bearer is refused.
    mixed = env.client.post(
        url,
        json=body,
        headers=env.data.agent_headers() | env.owner_headers,
    )
    assert mixed.status_code == 401
    assert env.stored(consent["request_id"]).state == "PENDING"
    assert verification_of(env, consent).verification_method == "sd_jwt_demo"
    assert env.data.verifier.calls == []


def test_P3_ALT_a_citizen_post_needs_the_csrf_token(env) -> None:
    _, consent = env.consent()
    response = choose(env, consent["request_id"], headers={})
    assert response.status_code == 403
    assert env.data.verifier.calls == []


def test_P3_ALT_another_citizen_gets_404(env) -> None:
    _, consent = env.consent()
    other = env.data.login(env.other_client, env.data.other)
    response = env.other_client.post(
        f"/api/v1/citizen/consents/{consent['request_id']}/method",
        json={"method": ALTERNATIVE},
        headers=other,
    )
    assert response.status_code == 404
    assert error_code(response) == "NOT_FOUND"
    unknown = choose(env, str(uuid4()))
    assert unknown.status_code == 404
    assert env.data.verifier.calls == []


def test_P3_ALT_the_choice_is_single_use(env) -> None:
    _, consent = env.consent()
    assert choose(env, consent["request_id"]).status_code == 200
    again = choose(env, consent["request_id"])
    assert again.status_code == 409
    assert error_code(again) == "CONFLICT"
    assert len(env.data.verifier.calls) == 1
    assert events(env).count("VERIFICATION_METHOD_CHOSEN") == 1


def test_P3_ALT_a_choice_after_a_wallet_decision_or_completion_is_409(env) -> None:
    _, decided = env.consent()
    assert env.decide(decided["request_id"]).status_code == 200
    assert choose(env, decided["request_id"]).status_code == 409
    workflow, chosen = assisted(env)
    assert env.receipt(claims_for(env, workflow, chosen)).status_code == 200
    assert choose(env, chosen["request_id"]).status_code == 409


def test_P3_ALT_a_wallet_decision_after_the_choice_is_refused(env) -> None:
    _, consent = assisted(env)
    response = env.decide(consent["request_id"])
    assert response.status_code == 409
    assert verification_of(env, consent).verification_method == "assisted_manual"


def test_P3_ALT_an_expired_consent_cannot_be_chosen(env) -> None:
    _, consent = env.consent()
    env.data.advance(timedelta(seconds=901))
    response = choose(env, consent["request_id"])
    assert response.status_code == 403
    assert error_code(response) == "CONSENT_EXPIRED"
    assert env.data.verifier.calls == []


def test_P3_ALT_a_verifier_failure_leaves_the_request_unchanged(env) -> None:
    _, consent = env.consent()
    env.data.verifier.fail = True
    response = choose(env, consent["request_id"])
    assert response.status_code == 500
    assert env.stored(consent["request_id"]).state == "PENDING"
    assert verification_of(env, consent).verification_method == "sd_jwt_demo"
    assert "VERIFICATION_METHOD_CHOSEN" not in events(env)


# Receipt labelling and acceptance


def test_P3_ALT_an_assisted_receipt_is_stored_as_assisted_manual(env) -> None:
    workflow, consent = assisted(env)
    claims = claims_for(env, workflow, consent)
    response = env.receipt(claims)
    assert response.status_code == 200, response.text
    stored = next(iter(env.data.repository.receipt_rows.values())).receipt
    assert stored.verification_method == "assisted_manual"
    assert stored.assurance_level == "assisted_unverified"
    assert "sd_jwt_demo" not in json.dumps(
        stored.model_dump(mode="json"), sort_keys=True
    )
    kinds = events(env)
    assert kinds.count("ASSISTED_VERIFICATION_COMPLETED") == 1
    assert "VERIFICATION_SUCCEEDED" not in kinds
    assert verification_of(env, consent).state == "VERIFIED"


def test_P3_ALT_a_rejected_assisted_receipt_does_not_advance_the_branch(env) -> None:
    workflow, consent = assisted(env)
    response = env.receipt(claims_for(env, workflow, consent, result="REJECTED"))
    assert response.status_code == 200
    assert response.json()["status"] == "REJECTED"
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_VERIFICATION"
    assert "VERIFICATION_SUCCEEDED" not in events(env)
    assert events(env).count("VERIFICATION_FAILED") == 1
    assert "ASSISTED_VERIFICATION_COMPLETED" not in events(env)


@pytest.mark.parametrize(
    "result, expected",
    [
        ("VERIFIED", ["ASSISTED_VERIFICATION_COMPLETED"]),
        # A refusal also ends the longer wait the desk choice had opened.
        ("REJECTED", ["VERIFICATION_FAILED", "DESK_WAIT_ENDED"]),
    ],
)
def test_CONS_02_FIX_MINOR_assisted_audit_matches_outcome(env, result, expected):
    workflow, consent = assisted(env)
    before = len(env.data.repository.audit_events)
    response = env.receipt(claims_for(env, workflow, consent, result=result))
    assert response.status_code == 200, response.text
    rows = env.data.repository.audit_events[before:]
    assert [row.event_type for row in rows] == expected
    assert str(rows[0].workflow_id) == workflow["workflow_id"]
    assert str(rows[0].consent_request_id) == consent["request_id"]
    assert rows[0].verification_request_id == verification_of(env, consent).id


def test_P3_ALT_an_assisted_receipt_is_refused_when_the_policy_lacks_the_alternative(
    env,
) -> None:
    workflow, consent = assisted(env)
    drop_alternatives(env)
    response = env.receipt(claims_for(env, workflow, consent))
    assert response.status_code == 403
    assert error_code(response) == "POLICY_DENIED"
    assert env.data.repository.receipt_rows == {}
    assert verification_of(env, consent).state == "AWAITING_PRESENTATION"


def test_P3_ALT_an_assisted_receipt_is_refused_when_the_citizen_chose_the_credential(
    env,
) -> None:
    workflow, consent = env.consent()
    assert env.decide(consent["request_id"]).status_code == 200
    response = env.receipt(claims_for(env, workflow, consent))
    assert response.status_code in {403, 409}
    assert error_code(response) == "VERIFIER_MISMATCH"
    assert env.data.repository.receipt_rows == {}


def test_P3_ALT_a_credential_receipt_is_refused_for_an_assisted_request(env) -> None:
    workflow, consent = assisted(env)
    claims = claims_for(
        env, workflow, consent, method="sd_jwt_demo", level="credential_demo"
    )
    response = env.receipt(claims)
    assert error_code(response) == "VERIFIER_MISMATCH"
    assert env.data.repository.receipt_rows == {}


@pytest.mark.parametrize(
    "method,level",
    [
        ("assisted_manual", "credential_demo"),
        ("sd_jwt_demo", "assisted_unverified"),
    ],
)
def test_P3_ALT_a_mismatched_method_and_level_pair_is_refused(
    env, method, level
) -> None:
    workflow, consent = assisted(env)
    claims = claims_for(env, workflow, consent, method=method, level=level)
    response = env.receipt(claims)
    assert error_code(response) == "VERIFIER_MISMATCH"
    assert env.data.repository.receipt_rows == {}


def test_P3_ALT_a_receipt_without_an_assurance_level_is_refused(env) -> None:
    workflow, consent = assisted(env)
    claims = claims_for(env, workflow, consent)
    del claims["assurance_level"]
    response = env.receipt(claims)
    assert response.status_code == 403
    assert error_code(response) == "INVALID_SIGNATURE"
    assert env.data.repository.receipt_rows == {}


def test_P3_ALT_a_replayed_or_wrong_workflow_assisted_receipt_is_refused(env) -> None:
    workflow, consent = assisted(env)
    wrong = env.receipt(claims_for(env, workflow, consent, workflow_id=str(uuid4())))
    assert error_code(wrong) == "VERIFIER_MISMATCH"
    claims = claims_for(env, workflow, consent)
    assert env.receipt(claims).status_code == 200
    replay = env.receipt(claims)
    assert replay.status_code == 409
    assert error_code(replay) == "CONFLICT"
    assert len(env.data.repository.receipt_rows) == 1


def test_P3_ALT_the_credential_path_is_unchanged(env) -> None:
    _, stored, claims = env.prepared()
    receipt = next(iter(env.data.repository.receipt_rows.values())).receipt
    assert receipt.verification_method == "sd_jwt_demo"
    assert receipt.assurance_level == "credential_demo"
    assert verification_of(env, {"request_id": str(stored.id)}).state == "VERIFIED"
    assert "VERIFICATION_SUCCEEDED" in events(env)
    assert "ASSISTED_VERIFICATION_COMPLETED" not in events(env)


def execution_stores(env: ExecutionFlow) -> tuple:
    repo = env.data.repository
    return deepcopy(
        (
            repo.workflows,
            repo.operations,
            repo.grants,
            repo.consents,
            repo.verifications,
            repo.receipt_rows,
            repo.execution_rows,
            repo.intents,
            repo.grant_intents,
            env.data.service.calls,
        )
    )


def test_ALT_assisted_receipt_refused_at_execution_after_policy_drops_alternative(
    env,
) -> None:
    workflow, consent = assisted(env)
    assert env.receipt(claims_for(env, workflow, consent)).status_code == 200
    stored = env.stored(consent["request_id"])
    assert env.approve(stored.operation_ref).status_code == 200
    drop_alternatives(env)
    before = execution_stores(env)
    before_events = [(e.id, e.event_type) for e in env.data.repository.audit_events]
    refused = env.execute(workflow)
    assert refused.status_code == 403
    assert error_code(refused) == "POLICY_DENIED"
    assert execution_stores(env) == before
    assert not env.data.repository.execution_rows
    assert all(g.state == "ACTIVE" for g in env.data.repository.grants.values())
    rows = env.data.repository.audit_events
    assert [(e.id, e.event_type) for e in rows[:-1]] == before_events
    assert rows[-1].event_type == "POLICY_DENIAL"
    assert rows[-1].subject_ref == stored.subject_ref
    assert rows[-1].workflow_id == stored.workflow_id
    assert rows[-1].operation_ref == stored.operation_ref
    assert_no_markers(repr(vars(rows[-1])))


def test_ALT_assisted_receipt_with_wrong_assurance_refused_at_execution(env) -> None:
    workflow, consent = assisted(env)
    assert env.receipt(claims_for(env, workflow, consent)).status_code == 200
    stored = env.stored(consent["request_id"])
    assert env.approve(stored.operation_ref).status_code == 200
    repo = env.data.repository
    record = next(iter(repo.receipt_rows.values()))
    # Simulate stored data drift after acceptance to test execution's own guard.
    repo.receipt_rows[record.id] = replace(
        record,
        receipt=record.receipt.model_copy(
            update={"assurance_level": "credential_demo"}
        ),
    )
    before = execution_stores(env)
    before_events = [(e.id, e.event_type) for e in repo.audit_events]
    refused = env.execute(workflow)
    assert refused.status_code == 403
    assert error_code(refused) == "VERIFIER_MISMATCH"
    assert execution_stores(env) == before
    assert not repo.execution_rows
    assert all(g.state == "ACTIVE" for g in repo.grants.values())
    assert [(e.id, e.event_type) for e in repo.audit_events] == before_events


# Never equal


def test_P3_ALT_views_show_method_and_level_never_a_bare_verified(env) -> None:
    workflow, consent = assisted(env)
    assert env.receipt(claims_for(env, workflow, consent)).status_code == 200
    agent = env.client.get(
        f"/api/v1/consents/{consent['request_id']}", headers=env.data.agent_headers()
    )
    citizen = env.client.get(
        f"/api/v1/citizen/consents/{consent['request_id']}", headers=env.owner_headers
    )
    for view in (agent.json(), citizen.json()):
        assert view["verification_method"] == "assisted_manual"
        assert view["assurance_level"] == "assisted_unverified"
        assert "sd_jwt_demo" not in json.dumps(view)
        assert "credential_demo" not in json.dumps(view)
    page = env.client.get("/api/v1/citizen/activity", headers=env.owner_headers)
    items = page.json()["items"]
    assisted_items = [
        i for i in items if i["event_type"] == "ASSISTED_VERIFICATION_COMPLETED"
    ]
    assert [i["result"] for i in assisted_items] == ["ASSISTED_UNVERIFIED"]
    chosen = [i for i in items if i["event_type"] == "VERIFICATION_METHOD_CHOSEN"]
    assert [i["result"] for i in chosen] == ["CHOSEN"]
    assert not [i for i in items if i["event_type"] == "VERIFICATION_SUCCEEDED"]
    assert not [i for i in items if i["result"] in {"SUCCEEDED", "VERIFIED"}]


def test_P3_ALT_the_policy_engine_input_carries_method_and_level(
    env, monkeypatch
) -> None:
    seen = []
    original = PolicyEngine.check_execution

    def spy(self, grant, consent, receipt, now):
        seen.append(receipt)
        return original(self, grant, consent, receipt, now)

    monkeypatch.setattr(PolicyEngine, "check_execution", spy)
    workflow, consent = assisted(env)
    assert env.receipt(claims_for(env, workflow, consent)).status_code == 200
    stored = env.stored(consent["request_id"])
    assert env.approve(stored.operation_ref).status_code == 200
    assert env.execute(workflow).status_code == 200
    final = [view for view in seen if view is not None][-1]
    assert final.verification_method == "assisted_manual"
    assert final.assurance_level == "assisted_unverified"


# AGENT-03 and AGENT-11


def test_P3_ALT_AGENT_03_after_a_rejected_credential_the_agent_sees_but_cannot_start(
    env,
) -> None:
    _, consent = env.consent()
    rejected = env.decide(
        consent["request_id"], decision="REJECTED", approved_claims=[]
    )
    assert rejected.status_code == 200
    listed = env.client.get(
        "/api/v1/services/demo-hospital/alternatives",
        params={"operation": "book_appointment"},
        headers=env.data.agent_headers(),
    )
    assert [item["method"] for item in listed.json()["items"]] == [ALTERNATIVE]
    url = f"/api/v1/citizen/consents/{consent['request_id']}/method"
    started = env.client.post(
        url, json={"method": ALTERNATIVE}, headers=env.data.agent_headers()
    )
    assert started.status_code == 401
    assert env.data.verifier.calls == []
    assert "VERIFICATION_METHOD_CHOSEN" not in events(env)


def test_P3_ALT_AGENT_11_a_service_without_alternatives_ends_in_a_sanitized_result(
    env,
) -> None:
    listed = env.client.get(
        "/api/v1/services/demo-attendant/alternatives",
        params={"operation": "issue_attendant_pass"},
        headers=env.data.agent_headers(),
    )
    assert listed.status_code == 200
    assert listed.json() == {"items": [], "next_cursor": None}
    _, consent = env.consent()
    drop_alternatives(env)
    denied = choose(env, consent["request_id"])
    assert error_code(denied) == "POLICY_DENIED"
    assert set(denied.json()["error"]) == {"code", "message"}


# Privacy and audit


def test_P3_ALT_no_claim_value_or_token_reaches_rows_logs_or_results(
    env, caplog
) -> None:
    workflow, consent = assisted(env)
    claims = claims_for(env, workflow, consent)
    token = jwt.encode(
        claims,
        env.data.receipt_key,
        algorithm="ES256",
        headers={"typ": "svagrant-receipt+jwt"},
    )
    response = env.receipt(claims, token=token)
    assert response.status_code == 200
    outputs = [
        response.text,
        env.client.get(
            f"/api/v1/consents/{consent['request_id']}",
            headers=env.data.agent_headers(),
        ).text,
        env.client.get("/api/v1/citizen/activity", headers=env.owner_headers).text,
        repr(env.data.repository.audit_events),
        caplog.text,
    ]
    for text in outputs:
        assert_no_markers(text)
        assert token not in text
        assert env.data.verifier.nonce not in text
    columns = {name for name in AuditEvent.__table__.c.keys()}
    assert not {"claims", "claim_value", "method", "assurance_level"} & columns


def test_P3_ALT_the_new_events_keep_the_audit_chain_intact() -> None:
    database = create_engine("sqlite://")
    AuditEvent.__table__.create(database)
    refs = {
        name: uuid4()
        for name in (
            "subject_ref",
            "agent_ref",
            "service_ref",
            "workflow_id",
            "operation_ref",
            "consent_request_id",
            "verification_request_id",
        )
    }
    for kind in (
        EventType.CONSENT_REQUESTED,
        EventType.VERIFICATION_METHOD_CHOSEN,
        EventType.ASSISTED_VERIFICATION_COMPLETED,
    ):
        with Session(database) as db, db.begin():
            record(db, kind, **refs)
    with Session(database) as db:
        result = chain.verify(db)
    assert result.ok
    assert result.count == 3
    database.dispose()


# Schema


def test_P3_ALT_offline_migration_adds_both_columns_and_the_pair_check() -> None:
    sql = offline_sql()
    assert (
        "ALTER TABLE verification_requests ADD COLUMN verification_method "
        "VARCHAR(32) DEFAULT 'sd_jwt_demo' NOT NULL;"
    ) in sql
    assert (
        "ALTER TABLE verification_receipts ADD COLUMN assurance_level "
        "VARCHAR(32) DEFAULT 'credential_demo' NOT NULL;"
    ) in sql
    assert (
        "ck_receipts_assurance_level CHECK (assurance_level IN "
        "('credential_demo', 'assisted_unverified'))"
    ) in sql
    pair = "ck_receipts_method_assurance_pair CHECK"
    assert pair in sql
    body = sql[sql.index(pair) :].split(";")[0]
    assert "'sd_jwt_demo' AND assurance_level = 'credential_demo'" in body
    assert "'assisted_manual' AND assurance_level = 'assisted_unverified'" in body
    assert "ck_verification_requests_method CHECK" in sql
