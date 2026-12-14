"""HELD-03: simultaneous participant actions (story.md 38.5)."""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event
from uuid import uuid4

ROUNDS = 3


def race(*calls):
    """Start every call at the same moment and return the responses in order."""
    gate = Barrier(len(calls))

    def run(call):
        gate.wait(10)
        return call()

    with ThreadPoolExecutor(max_workers=len(calls)) as pool:
        futures = [pool.submit(run, call) for call in calls]
        return [future.result(timeout=30) for future in futures]


def codes(responses):
    return sorted(
        "OK" if r.status_code < 400 else r.json()["error"]["code"] for r in responses
    )


def test_HELD_03_two_wallet_decisions_on_one_consent_only_one_wins(env):
    """Expected: of two simultaneous wallet decisions on the same consent exactly
    one is APPROVED; the loser is 409 CONFLICT (api-reference.md Consents: 'A
    second decision is 409'); one event, one verifier challenge request."""
    for _ in range(ROUNDS):
        _, view = env.consent()
        request_id = view["request_id"]
        before = len(env.data.verifier.calls)

        results = race(
            lambda request_id=request_id: env.decide(request_id),
            lambda request_id=request_id: env.decide(request_id),
        )

        assert codes(results) == ["CONFLICT", "OK"], [r.text for r in results]
        assert env.stored(request_id).state == "APPROVED"
        assert len(env.data.verifier.calls) == before + 1
        assert [
            e.decision
            for e in env.data.repository.events
            if e.consent_request_id == env.stored(request_id).id
        ] == ["APPROVED"]


def test_HELD_03_two_approvals_of_one_operation_only_one_wins(env):
    """Expected: of two simultaneous citizen approvals of the same operation
    exactly one succeeds, the other is 409 CONFLICT, and exactly one
    OPERATION_AUTHORIZATION grant exists (api-reference.md Operations: 'another
    branch state gives 409')."""
    for _ in range(ROUNDS):
        _workflow, consent, _claims = env.prepared(approved=False)

        results = race(
            lambda consent=consent: env.approve(consent.operation_ref),
            lambda consent=consent: env.approve(consent.operation_ref),
        )

        assert codes(results) == ["CONFLICT", "OK"], [r.text for r in results]
        operation_grants = [
            g
            for g in env.data.repository.grants.values()
            if g.operation_ref == consent.operation_ref
            and g.grant_type == "OPERATION_AUTHORIZATION"
        ]
        assert len(operation_grants) == 1


def test_HELD_03_two_executes_with_different_keys_dispatch_once(env):
    """Expected: of two simultaneous executes with different idempotency keys
    exactly one dispatches; the other is 409 CONFLICT (reserved) or
    GRANT_CONSUMED (already used) (api-reference.md Operations); the fake service
    sees exactly one call and one execution row exists."""
    for _ in range(ROUNDS):
        workflow, _consent, _claims = env.prepared()
        calls_before = len(env.data.service.calls)
        rows_before = len(env.data.repository.execution_rows)

        results = race(
            lambda workflow=workflow: env.execute(workflow, key=uuid4()),
            lambda workflow=workflow: env.execute(workflow, key=uuid4()),
        )

        assert sum(r.status_code == 200 for r in results) == 1, [
            r.text for r in results
        ]
        loser = next(r for r in results if r.status_code != 200)
        assert loser.json()["error"]["code"] in {"CONFLICT", "GRANT_CONSUMED"}
        assert len(env.data.service.calls) == calls_before + 1
        assert len(env.data.repository.execution_rows) == rows_before + 1
        assert env.branch_state(workflow["workflow_id"]) == "COMPLETED"


def test_HELD_03_overlapping_execute_is_refused_while_the_first_is_in_flight(env):
    """Expected: a second execute with a different key sent while the first one
    is inside the service call is 409 CONFLICT, and the service still sees one
    call (ADR-021; api-reference.md Operations)."""
    workflow, _consent, _claims = env.prepared()
    entered, release = Event(), Event()

    def pause():
        entered.set()
        assert release.wait(10)

    env.data.service.on_execute = pause
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(env.execute, workflow, key=uuid4())
        assert entered.wait(10)
        try:
            second = env.execute(workflow, key=uuid4())
        finally:
            release.set()
        assert first.result(timeout=10).json()["state"] == "SUCCEEDED"

    assert second.status_code == 409
    assert second.json()["error"]["code"] == "CONFLICT"
    assert len(env.data.service.calls) == 1


def test_HELD_03_same_key_twice_at_once_dispatches_once(env):
    """Expected: two simultaneous executes with the same key and body produce one
    dispatch; each answer is the one execution or 409 CONFLICT for the in-flight
    duplicate (ADR-018; api-reference.md Operations)."""
    workflow, _consent, _claims = env.prepared()
    key = uuid4()

    results = race(
        lambda: env.execute(workflow, key=key),
        lambda: env.execute(workflow, key=key),
    )

    assert any(r.status_code == 200 for r in results), [r.text for r in results]
    for r in results:
        assert r.status_code == 200 or r.json()["error"]["code"] == "CONFLICT"
    assert len(env.data.service.calls) == 1
    assert len(env.data.repository.execution_rows) == 1


def test_HELD_03_control_sequential_actions_each_succeed_once(env):
    """Expected: the same actions without a race each succeed exactly once
    (positive control)."""
    _, view = env.consent()
    assert env.decide(view["request_id"]).status_code == 200
    workflow, consent, _claims = env.prepared(approved=False)
    assert env.approve(consent.operation_ref).status_code == 200
    assert env.execute(workflow, key=uuid4()).status_code == 200
    assert len(env.data.service.calls) == 1
