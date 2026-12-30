"""ISSUE-011: the verifier call holds no lock, and a lost approval can be re-sent.

Real routes, rules and policy engine run; only persistence and the verifier are
test adapters.
"""

import logging
from dataclasses import replace
from datetime import timedelta
from uuid import uuid4

import pytest
from test_alt import ALTERNATIVE, choose, claims_for, events, verification_of
from test_execution import ExecutionFlow
from test_execution import env as env
from test_workflow_cancel import cancel

from svagrant_gateway.auth.repository import Identity
from svagrant_gateway.consent import service

FIRST = "TEST_PRIVATE_NONCE_first_" + "a" * 24
SECOND = "TEST_PRIVATE_NONCE_second_" + "b" * 24


def reissue(env: ExecutionFlow, request_id: str, *, headers=None, **changes):
    body = {"wallet_account_ref": str(env.data.owner.wallet_account), **changes}
    return env.client.post(
        f"/api/v1/wallet/consents/{request_id}/challenge",
        json=body,
        headers=env.data.wallet_headers if headers is None else headers,
    )


def lost_approval(env: ExecutionFlow) -> tuple[dict, dict]:
    """An approval whose response never reaches the wallet."""
    workflow, consent = env.consent()
    env.data.verifier.nonce = FIRST
    assert env.decide(consent["request_id"]).status_code == 200
    env.data.verifier.nonce = SECOND
    return workflow, consent


def rows(env: ExecutionFlow):
    repo = env.data.repository
    return (
        dict(repo.consents),
        dict(repo.verifications),
        dict(repo.operations),
        list(repo.events),
    )


def revoke(env: ExecutionFlow) -> None:
    grant = next(iter(env.data.repository.grants.values()))
    reply = env.client.post(
        f"/api/v1/citizen/delegations/{grant.id}/revoke", headers=env.owner_headers
    )
    assert reply.status_code == 200, reply.text


def expire(env: ExecutionFlow, request_id: str) -> None:
    deadline = env.stored(request_id).expires_at
    # A challenge inside the consent's window, so only the clock moves.
    env.data.verifier.expires_at = deadline
    env.data.auth.now = deadline


def during_call(env: ExecutionFlow, action) -> None:
    """The action happens while the gateway waits for the verifier."""

    def hook() -> None:
        assert env.data.repository.active_transactions == 0
        action()

    env.data.verifier.during = hook


def code(response) -> str:
    return response.json()["error"]["code"]


@pytest.mark.parametrize("path", ["decide", "choose_method"])
def test_ISSUE_011_CONS_01_verifier_is_called_with_no_transaction_open(env, path):
    _, consent = env.consent()
    seen = []
    during_call(env, lambda: seen.append(True))
    send = env.decide if path == "decide" else lambda ref: choose(env, ref)
    assert send(consent["request_id"]).status_code == 200
    assert seen == [True]


def interfere(env: ExecutionFlow, kind: str, workflow: dict, consent: dict):
    request_id = consent["request_id"]
    stored = env.stored(request_id)

    def policy() -> None:
        env.data.repository.consents[stored.id] = replace(
            env.stored(request_id), policy_version="0.9.0"
        )

    def approval():
        # As a second gateway process would: it does not share the in-flight
        # guard, so only the second pass can refuse the first approval.
        service._in_flight.clear()
        return env.decide(request_id)

    return {
        "cancel": lambda: cancel(env, workflow),
        "approval": approval,
        "rejection": lambda: env.decide(
            request_id, decision="REJECTED", approved_claims=[]
        ),
        "revocation": lambda: revoke(env),
        "expiry": lambda: expire(env, request_id),
        "policy": policy,
    }[kind]


@pytest.mark.parametrize(
    "path, kind, status, expected, final",
    [
        ("decide", "cancel", 409, "CONFLICT", "CANCELLED"),
        ("decide", "approval", 409, "CONFLICT", "APPROVED"),
        ("decide", "rejection", 409, "CONFLICT", "REJECTED"),
        ("decide", "revocation", 403, "GRANT_REQUIRED", "PENDING"),
        ("decide", "expiry", 403, "CONSENT_EXPIRED", "EXPIRED"),
        ("decide", "policy", 409, "POLICY_CHANGED", "SUPERSEDED"),
        ("choose_method", "cancel", 409, "CONFLICT", "CANCELLED"),
        ("choose_method", "approval", 409, "CONFLICT", "APPROVED"),
        ("choose_method", "revocation", 403, "GRANT_REQUIRED", "PENDING"),
        ("choose_method", "expiry", 403, "CONSENT_EXPIRED", "PENDING"),
        ("choose_method", "policy", 409, "POLICY_CHANGED", "PENDING"),
    ],
)
def test_ISSUE_011_CONS_01_change_during_the_verifier_call_refuses_the_approval(
    env, path, kind, status, expected, final
):
    workflow, consent = env.consent()
    action = interfere(env, kind, workflow, consent)
    after = []

    def act() -> None:
        reply = action()
        assert reply is None or reply.status_code == 200, reply.text
        after.append((rows(env), events(env)))

    during_call(env, act)
    send = env.decide if path == "decide" else lambda ref: choose(env, ref)
    response = send(consent["request_id"])
    assert (response.status_code, code(response)) == (status, expected)
    assert env.stored(consent["request_id"]).state == final
    ((held, audited),) = after
    added = events(env)[len(audited) :]
    assert set(added) <= {"POLICY_DENIAL"}
    if path == "decide" and kind in {"expiry", "policy"}:
        # The decision's own late write: the consent's end state and its
        # verification, and nothing else.
        consents, verifications, operations, decisions = held
        stored = env.stored(consent["request_id"])
        verification = verification_of(env, consent)
        held = (
            {**consents, stored.id: replace(consents[stored.id], state=final)},
            {
                **verifications,
                verification.id: replace(
                    verifications[verification.id], state="EXPIRED"
                ),
            },
            operations,
            decisions,
        )
    assert rows(env) == held


@pytest.mark.parametrize("path", ["decide", "choose_method"])
def test_ISSUE_011_CONS_01_verifier_failure_stays_pending_and_retryable(env, path):
    _, consent = env.consent()
    send = env.decide if path == "decide" else lambda ref: choose(env, ref)
    before = rows(env), events(env)
    env.data.verifier.fail = True
    assert code(send(consent["request_id"])) == "INTERNAL_ERROR"
    assert (rows(env), events(env)) == before
    env.data.verifier.fail = False
    assert send(consent["request_id"]).status_code == 200


def test_ISSUE_011_CONS_01_lost_approval_is_reissued_for_the_same_challenge(env):
    workflow, consent = lost_approval(env)
    request_id = consent["request_id"]
    stored = env.stored(request_id)
    before_events = events(env)
    before_consent_events = list(env.data.repository.events)
    env.data.auth.now += timedelta(seconds=60)
    response = reissue(env, request_id)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "APPROVED"
    assert body["nonce"] == SECOND
    assert body["challenge_ref"] == str(stored.verifier_challenge_ref)
    assert body["audience"] == "demo-hospital"
    (_, first), (_, again) = env.data.verifier.calls
    assert again == first
    assert env.stored(request_id) == stored
    verification = verification_of(env, consent)
    assert verification.state == "AWAITING_PRESENTATION"
    assert verification.expires_at == env.data.auth.now + timedelta(minutes=5)
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_VERIFICATION"
    assert env.data.repository.events == before_consent_events
    assert events(env) == [*before_events, "VERIFICATION_CHALLENGE_REISSUED"]
    row = env.data.repository.audit_events[-1]
    assert row.consent_request_id == stored.id
    assert row.verification_request_id == verification.id
    assert row.subject_ref == stored.subject_ref
    page = env.client.get("/api/v1/citizen/activity", headers=env.owner_headers)
    assert [
        item["result"]
        for item in page.json()["items"]
        if item["event_type"] == "VERIFICATION_CHALLENGE_REISSUED"
    ] == ["REISSUED"]
    # Never cached: a second call asks the verifier again.
    env.data.verifier.nonce = FIRST
    assert reissue(env, request_id).json()["nonce"] == FIRST


def test_ISSUE_011_CONS_01_reissue_calls_the_verifier_with_no_transaction_open(env):
    _, consent = lost_approval(env)
    seen = []
    during_call(env, lambda: seen.append(True))
    assert reissue(env, consent["request_id"]).status_code == 200
    assert seen == [True]


def refused(env: ExecutionFlow, request_id: str, status: int, expected: str, **kw):
    before = rows(env)
    calls = len(env.data.verifier.calls)
    response = reissue(env, request_id, **kw)
    assert (response.status_code, code(response)) == (status, expected)
    assert "nonce" not in response.text
    assert rows(env) == before
    assert len(env.data.verifier.calls) == calls
    assert "VERIFICATION_CHALLENGE_REISSUED" not in events(env)


@pytest.mark.parametrize("account", ["another citizen", "unknown", "inactive"])
def test_ISSUE_011_AUTH_reissue_is_only_for_the_subjects_wallet(env, account):
    _, consent = lost_approval(env)
    changes = {}
    if account == "inactive":
        env.data.auth.repository.users[env.data.owner.wallet_account] = Identity(
            env.data.owner.user_id, False
        )
    else:
        ref = env.data.other.wallet_account if account != "unknown" else uuid4()
        changes["wallet_account_ref"] = str(ref)
    refused(env, consent["request_id"], 403, "SUBJECT_MISMATCH", **changes)


@pytest.mark.parametrize("state", ["PENDING", "REJECTED", "CANCELLED"])
def test_ISSUE_011_CONS_02_reissue_needs_an_approved_consent(env, state):
    workflow, consent = env.consent()
    if state == "REJECTED":
        reply = env.decide(
            consent["request_id"], decision="REJECTED", approved_claims=[]
        )
        assert reply.status_code == 200
    if state == "CANCELLED":
        assert cancel(env, workflow).status_code == 200
    assert env.stored(consent["request_id"]).state == state
    refused(env, consent["request_id"], 409, "CONFLICT")


def test_ISSUE_011_CONS_03_reissue_after_expiry_is_consent_expired(env):
    _, consent = lost_approval(env)
    expire(env, consent["request_id"])
    refused(env, consent["request_id"], 403, "CONSENT_EXPIRED")


def test_ISSUE_011_CONS_01_reissue_refuses_an_assisted_request(env):
    _, consent = env.consent()
    assert choose(env, consent["request_id"]).status_code == 200
    refused(env, consent["request_id"], 409, "CONFLICT")


def test_ISSUE_011_CONS_01_reissue_refuses_an_already_verified_request(env):
    _, stored, claims = env.prepared(receipt=False)
    assert env.receipt(claims).status_code == 200
    refused(env, str(stored.id), 409, "CONFLICT")


def test_ISSUE_011_AUTH_reissue_needs_an_active_grant(env):
    _, consent = lost_approval(env)
    revoke(env)
    assert env.stored(consent["request_id"]).state == "APPROVED"
    refused(env, consent["request_id"], 403, "GRANT_REQUIRED")


@pytest.mark.parametrize(
    "change, status, expected",
    [
        ({"policy_version": "0.9.0"}, 409, "POLICY_CHANGED"),
        ({"service_id": "demo-unknown"}, 403, "POLICY_DENIED"),
    ],
)
def test_ISSUE_011_AUTH_11_reissue_needs_the_current_policy(
    env, change, status, expected
):
    _, consent = lost_approval(env)
    stored = env.stored(consent["request_id"])
    env.data.repository.consents[stored.id] = replace(stored, **change)
    refused(env, consent["request_id"], status, expected)
    assert env.stored(consent["request_id"]).state == "APPROVED"


def test_ISSUE_011_CONS_01_reissue_of_an_unknown_consent_is_404(env):
    refused(env, str(uuid4()), 404, "NOT_FOUND")


@pytest.mark.parametrize(
    "extra",
    [
        {"nonce": FIRST},
        {"approved_claims": ["full_name"]},
        {"challenge_ref": "00000000-0000-4000-8000-000000000001"},
        {"cross_device": "yes"},
    ],
)
def test_ISSUE_011_PRIV_reissue_body_takes_no_other_field(env, extra):
    _, consent = lost_approval(env)
    refused(env, consent["request_id"], 422, "VALIDATION_ERROR", **extra)


def test_ISSUE_011_AUTH_reissue_route_is_for_the_wallet_service_only(env):
    _, consent = lost_approval(env)
    # The empty headers leave the citizen's session cookie and CSRF token.
    for headers in (
        {},
        env.owner_headers,
        env.data.agent_headers(),
        {"Authorization": "Bearer " + env.data.auth.tokens["hospital"]},
    ):
        refused(env, consent["request_id"], 401, "UNAUTHENTICATED", headers=headers)


@pytest.mark.parametrize("fault", ["unreachable", "audience", "expiry"])
def test_ISSUE_011_CONS_01_reissue_verifier_fault_commits_nothing(env, fault):
    _, consent = lost_approval(env)
    before = rows(env), events(env)
    if fault == "unreachable":
        env.data.verifier.fail = True
    elif fault == "audience":
        env.data.verifier.audience = "demo-attendant"
    else:
        env.data.verifier.expires_at = env.stored(
            consent["request_id"]
        ).expires_at + timedelta(seconds=1)
    response = reissue(env, consent["request_id"])
    assert (response.status_code, code(response)) == (500, "INTERNAL_ERROR")
    assert SECOND not in response.text
    assert (rows(env), events(env)) == before


@pytest.mark.parametrize(
    "kind, status, expected",
    [
        ("cancel", 409, "CONFLICT"),
        ("receipt", 409, "CONFLICT"),
        ("revocation", 403, "GRANT_REQUIRED"),
        ("expiry", 403, "CONSENT_EXPIRED"),
    ],
)
def test_ISSUE_011_CONS_01_change_during_the_reissue_call_returns_no_nonce(
    env, kind, status, expected
):
    workflow, stored, claims = env.prepared(receipt=False)
    env.data.verifier.nonce = SECOND
    after = []

    def act() -> None:
        if kind == "cancel":
            assert cancel(env, workflow).status_code == 200
        elif kind == "receipt":
            assert env.receipt(claims).status_code == 200
        elif kind == "revocation":
            revoke(env)
        else:
            expire(env, str(stored.id))
        after.append((rows(env), events(env)))

    during_call(env, act)
    response = reissue(env, str(stored.id))
    assert (response.status_code, code(response)) == (status, expected)
    assert SECOND not in response.text
    ((held, audited),) = after
    assert rows(env) == held
    assert set(events(env)[len(audited) :]) <= {"POLICY_DENIAL"}


def test_ISSUE_011_PRIV_05_reissued_nonce_stays_out_of_storage_logs_and_views(
    env, caplog
):
    caplog.set_level(logging.DEBUG)
    workflow, consent = lost_approval(env)
    request_id = consent["request_id"]
    response = reissue(env, request_id)
    # Positive control: the wallet response has it.
    assert SECOND in response.text
    repo = env.data.repository
    stored = repr((rows(env), [vars(row) for row in repo.audit_events]))
    agent = env.data.agent_headers(keyed=False)
    views = [
        env.client.get(path, headers=headers).text
        for path, headers in (
            (f"/api/v1/consents/{request_id}", agent),
            (f"/api/v1/workflows/{workflow['workflow_id']}", agent),
            (f"/api/v1/citizen/consents/{request_id}", env.owner_headers),
            (f"/api/v1/citizen/workflows/{workflow['workflow_id']}", env.owner_headers),
            ("/api/v1/citizen/activity", env.owner_headers),
        )
    ]
    for text in (stored, caplog.text, *views):
        assert "TEST_PRIVATE_NONCE" not in text


def deactivate_owner(env: ExecutionFlow) -> None:
    owner = env.data.owner
    env.data.auth.repository.users[owner.wallet_account] = Identity(
        owner.user_id, False
    )


@pytest.mark.parametrize("path", ["decide", "reissue"])
def test_ISSUE_011_AUTH_wallet_deactivated_during_the_verifier_call(env, path):
    _, consent = lost_approval(env) if path == "reissue" else env.consent()
    request_id = consent["request_id"]
    held = []

    def act() -> None:
        deactivate_owner(env)
        held.append((rows(env), events(env)))

    during_call(env, act)
    send = env.decide if path == "decide" else lambda ref: reissue(env, ref)
    response = send(request_id)
    assert (response.status_code, code(response)) == (403, "SUBJECT_MISMATCH")
    assert "nonce" not in response.text
    ((before, audited),) = held
    assert rows(env) == before
    assert set(events(env)[len(audited) :]) <= {"POLICY_DENIAL"}


def test_ISSUE_011_CONS_01_wallet_event_used_during_the_verifier_call(env):
    _, consent = env.consent()
    _, other = env.consent()
    event = str(uuid4())
    held = []

    def act() -> None:
        reply = env.decide(
            other["request_id"],
            decision="REJECTED",
            approved_claims=[],
            wallet_event_ref=event,
        )
        assert reply.status_code == 200, reply.text
        held.append((rows(env), events(env)))

    during_call(env, act)
    response = env.decide(consent["request_id"], wallet_event_ref=event)
    assert (response.status_code, code(response)) == (409, "CONFLICT")
    assert "nonce" not in response.text
    ((before, audited),) = held
    assert rows(env) == before
    assert set(events(env)[len(audited) :]) <= {"POLICY_DENIAL"}


@pytest.mark.parametrize("path", ["decide", "choose_method", "reissue"])
def test_ISSUE_046_CONS_03_verifier_is_told_when_the_consent_ends(env, path):
    _, consent = lost_approval(env) if path == "reissue" else env.consent()
    send = {
        "decide": env.decide,
        "choose_method": lambda ref: choose(env, ref),
        "reissue": lambda ref: reissue(env, ref),
    }[path]
    assert send(consent["request_id"]).status_code == 200
    _, request = env.data.verifier.calls[-1]
    assert request.expires_at == env.stored(consent["request_id"]).expires_at


@pytest.mark.parametrize("path", ["decide", "choose_method", "reissue"])
def test_ISSUE_046_CONS_03_late_in_the_consent_the_challenge_ends_with_it(env, path):
    _, consent = lost_approval(env) if path == "reissue" else env.consent()
    stored = env.stored(consent["request_id"])
    assert stored.expires_at == stored.issued_at + timedelta(minutes=15)
    env.data.auth.now = stored.issued_at + timedelta(minutes=11)
    send = {
        "decide": env.decide,
        "choose_method": lambda ref: choose(env, ref),
        "reissue": lambda ref: reissue(env, ref),
    }[path]
    response = send(consent["request_id"])
    assert response.status_code == 200, response.text
    expected = stored.expires_at
    if path == "choose_method":
        # The desk choice moves the consent's end, so the verifier's own five
        # minutes are no longer cut at the old one.
        expected = env.data.auth.now + timedelta(minutes=5)
    assert verification_of(env, consent).expires_at == expected


PATHS = ["decide", "choose_method", "reissue"]


def sender(env: ExecutionFlow, path: str):
    return {
        "decide": env.decide,
        "choose_method": lambda ref: choose(env, ref),
        "reissue": lambda ref: reissue(env, ref),
    }[path]


def ready(env: ExecutionFlow, path: str) -> tuple[dict, dict]:
    return lost_approval(env) if path == "reissue" else env.consent()


@pytest.mark.parametrize("second", PATHS)
@pytest.mark.parametrize("first", PATHS)
def test_ISSUE_011_CONS_01_one_verifier_call_at_a_time_per_consent(env, first, second):
    _, consent = ready(env, first)
    request_id = consent["request_id"]
    calls = len(env.data.verifier.calls)
    refusals = []

    def act() -> None:
        before = rows(env), events(env)
        refusals.append(sender(env, second)(request_id))
        assert (rows(env), events(env)) == before

    during_call(env, act)
    response = sender(env, first)(request_id)
    assert response.status_code == 200, response.text
    (refusal,) = refusals
    assert (refusal.status_code, code(refusal)) == (409, "CONFLICT")
    assert "nonce" not in refusal.text
    assert len(env.data.verifier.calls) == calls + 1
    if first != "choose_method":
        assert response.json()["nonce"] == env.data.verifier.nonce


def test_ISSUE_011_CONS_01_another_consent_is_not_blocked(env):
    _, consent = env.consent()
    _, other = env.consent()
    replies = []
    during_call(env, lambda: replies.append(env.decide(other["request_id"])))
    assert env.decide(consent["request_id"]).status_code == 200
    assert [reply.status_code for reply in replies] == [200]


@pytest.mark.parametrize("path", PATHS)
def test_ISSUE_011_CONS_01_verifier_failure_releases_the_consent(env, path):
    _, consent = ready(env, path)
    env.data.verifier.fail = True
    assert code(sender(env, path)(consent["request_id"])) == "INTERNAL_ERROR"
    assert service._in_flight == set()
    env.data.verifier.fail = False
    assert sender(env, path)(consent["request_id"]).status_code == 200
    assert service._in_flight == set()


@pytest.mark.parametrize("path", PATHS)
def test_ISSUE_011_CONS_01_refused_first_pass_releases_the_consent(env, path):
    _, consent = ready(env, path)
    stored = env.stored(consent["request_id"])
    if path == "decide":
        response = env.decide(consent["request_id"], approved_claims=[])
        assert code(response) == "CLAIM_NOT_ALLOWED"
    else:
        old = replace(stored, policy_version="0.9.0")
        env.data.repository.consents[stored.id] = old
        assert code(sender(env, path)(consent["request_id"])) == "POLICY_CHANGED"
        env.data.repository.consents[stored.id] = stored
    assert service._in_flight == set()
    assert sender(env, path)(consent["request_id"]).status_code == 200


@pytest.mark.parametrize("path", PATHS)
def test_ISSUE_011_AUTH_non_owner_learns_nothing_of_a_call_in_flight(env, path):
    _, consent = ready(env, path)
    request_id = consent["request_id"]
    stranger = str(env.data.other.wallet_account)
    headers = env.data.login(env.other_client, env.data.other)
    send, status, expected = {
        "decide": (
            lambda: env.decide(request_id, wallet_account_ref=stranger),
            403,
            "SUBJECT_MISMATCH",
        ),
        "choose_method": (
            lambda: env.other_client.post(
                f"/api/v1/citizen/consents/{request_id}/method",
                json={"method": ALTERNATIVE},
                headers=headers,
            ),
            404,
            "NOT_FOUND",
        ),
        "reissue": (
            lambda: reissue(env, request_id, wallet_account_ref=stranger),
            403,
            "SUBJECT_MISMATCH",
        ),
    }[path]
    replies = []
    during_call(env, lambda: replies.append(send()))
    assert sender(env, path)(request_id).status_code == 200
    (reply,) = replies
    assert (reply.status_code, code(reply)) == (status, expected)


# ISSUE-069: an approved request whose details never arrived stays listed


def pending(env: ExecutionFlow, account=None) -> list[dict]:
    response = env.client.get(
        "/api/v1/wallet/consents/pending",
        params={"account_ref": str(account or env.data.owner.wallet_account)},
        headers=env.data.wallet_headers,
    )
    assert response.status_code == 200, response.text
    assert "nonce" not in response.text
    assert FIRST not in response.text
    return response.json()["items"]


def listed(env: ExecutionFlow) -> list[tuple[str, str]]:
    return [(item["request_id"], item["status"]) for item in pending(env)]


def test_ISSUE_069_CONS_01_an_approved_request_is_listed_until_its_receipt(env):
    workflow, consent = lost_approval(env)
    request_id = consent["request_id"]
    assert listed(env) == [(request_id, "APPROVED")]
    assert pending(env, env.data.other.wallet_account) == []
    assert reissue(env, request_id).status_code == 200
    claims = claims_for(
        env, workflow, consent, method="sd_jwt_demo", level="credential_demo"
    )
    assert env.receipt(claims).status_code == 200
    assert listed(env) == []
    assert env.receipt({**claims, "jti": str(uuid4())}).status_code == 409
    assert code(reissue(env, request_id)) == "CONFLICT"


def branch_moved_on(env, workflow, consent):
    repo = env.data.repository
    ref = env.stored(consent["request_id"]).operation_ref
    repo.operations[ref] = replace(repo.operations[ref], state="CANCELLED")


def presentation_received(env, workflow, consent):
    verification = verification_of(env, consent)
    env.data.repository.verifications[verification.id] = replace(
        verification, state="VERIFIED"
    )


def old_policy(env, workflow, consent):
    stored = env.stored(consent["request_id"])
    env.data.repository.consents[stored.id] = replace(stored, policy_version="0.9.0")


@pytest.mark.parametrize(
    "change",
    [
        lambda env, workflow, consent: cancel(env, workflow),
        lambda env, workflow, consent: revoke(env),
        lambda env, workflow, consent: expire(env, consent["request_id"]),
        branch_moved_on,
        presentation_received,
        old_policy,
    ],
    ids=["cancel", "revocation", "expiry", "branch", "verification", "policy"],
)
def test_ISSUE_069_CONS_01_a_request_reissue_would_refuse_is_not_listed(env, change):
    workflow, consent = lost_approval(env)
    assert listed(env) == [(consent["request_id"], "APPROVED")]
    change(env, workflow, consent)
    assert listed(env) == []
    assert reissue(env, consent["request_id"]).status_code != 200


def test_ISSUE_069_CONS_01_a_desk_approval_is_not_listed(env):
    _, consent = env.consent()
    assert choose(env, consent["request_id"]).status_code == 200
    assert env.stored(consent["request_id"]).state == "APPROVED"
    assert listed(env) == []
