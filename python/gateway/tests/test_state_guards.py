"""AUTH-12, CONS-01: stale writes fail closed and roll back their audit events."""

from uuid import uuid4

import pytest
from consent_support import FakeVerifier
from test_execution import env as env
from test_workflow_cancel import cancel, stores


@pytest.mark.parametrize("kind", ["consent", "branch"])
def test_RACE_01_AUTH_12_memory_compare_and_set_preserves_cancelled_rows(env, kind):
    _, consent, _ = env.prepared(receipt=False)
    repo = env.data.repository
    with repo.transaction() as tx:
        if kind == "consent":
            stale = tx.consent(consent.id)
            assert tx.set_consent_state(stale.id, stale.state, "CANCELLED")
        else:
            stale = tx.operation(consent.operation_ref)
            assert tx.set_operation_state(stale.id, stale.state, "CANCELLED")
    before = stores(env)
    with repo.transaction() as tx:
        if kind == "consent":
            assert not tx.set_consent_state(stale.id, stale.state, "APPROVED")
            assert not tx.set_consent_state(uuid4(), "PENDING", "APPROVED")
            assert tx.consent(stale.id).state == "CANCELLED"
        else:
            assert not tx.set_operation_state(
                stale.id, stale.state, "AWAITING_OPERATION_APPROVAL"
            )
            assert not tx.set_operation_state(uuid4(), "ACTIVE", "AWAITING_CONSENT")
            assert tx.operation(stale.id).state == "CANCELLED"
    assert stores(env) == before


def test_RACE_02_CONS_01_cancelled_consent_cannot_be_approved(env):
    workflow, request = env.consent()
    assert cancel(env, workflow).status_code == 200
    assert env.stored(request["request_id"]).state == "CANCELLED"
    before = stores(env)
    response = env.decide(request["request_id"])
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert stores(env) == before


def test_RACE_03_AUTH_12_receipt_cannot_revive_a_cancelled_branch(env):
    workflow, consent, claims = env.prepared(receipt=False)
    assert cancel(env, workflow).status_code == 200
    before = stores(env)
    response = env.receipt(claims)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert stores(env) == before
    assert env.data.repository.operations[consent.operation_ref].state == "CANCELLED"
    assert not env.data.repository.receipt_rows
    assert not any(
        grant.grant_type == "OPERATION_AUTHORIZATION"
        for grant in env.data.repository.grants.values()
    )


def test_RACE_04_CONS_01_decision_compare_and_set_miss_rolls_back_every_write(env):
    _, request = env.consent()
    consent = env.stored(request["request_id"])
    repo = env.data.repository
    before = stores(env)

    reads = []

    def change_after_read(_grant):
        # The commit pass reads the grant again after its consent read.
        reads.append(True)
        if len(reads) == 2:
            with repo.transaction() as tx:
                assert tx.set_consent_state(consent.id, "PENDING", "CANCELLED")

    class InterleavingVerifier(FakeVerifier):
        def create_challenge(self, service, body):
            # Persist a different state after the decision read, using real CAS.
            repo.on_grant_read = change_after_read
            return super().create_challenge(service, body)

    env.client.app.state.verifier_client = InterleavingVerifier(env.data)
    response = env.decide(request["request_id"])
    repo.on_grant_read = None
    assert len(reads) == 2
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert stores(env) == before


def test_RACE_05_AUTH_12_branch_cas_miss_rolls_back_receipt_and_audit(env):
    _, consent, claims = env.prepared(receipt=False)
    repo = env.data.repository
    before = stores(env)
    changed = []

    def cancel_after_read(branch, locked):
        if locked and not changed:
            changed.append(branch.id)
            with repo.transaction() as tx:
                assert tx.set_operation_state(branch.id, branch.state, "CANCELLED")

    repo.on_operation_read = cancel_after_read
    response = env.receipt(claims)
    repo.on_operation_read = None
    assert changed == [consent.operation_ref]
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert stores(env) == before


def test_RACE_06_CONS_01_workflow_branch_consent_lock_order(env):
    _, request = env.consent()
    consent = env.stored(request["request_id"])
    repo = env.data.repository
    repo.locked_rows.clear()
    assert env.decide(request["request_id"]).status_code == 200
    expected = [
        ("workflow", consent.workflow_id),
        ("branch", consent.operation_ref),
        (
            "grant",
            next(
                g.id
                for g in repo.grants.values()
                if g.workflow_id == consent.workflow_id
            ),
        ),
        ("consent", consent.id),
    ]
    assert list(dict.fromkeys(repo.locked_rows)) == expected
    _, second, claims = env.prepared(receipt=False)
    repo.locked_rows.clear()
    assert env.receipt(claims).status_code == 200
    assert repo.locked_rows == [
        ("workflow", second.workflow_id),
        ("branch", second.operation_ref),
        ("consent", second.id),
    ]
    assert repo.operations[second.operation_ref].state == "AWAITING_OPERATION_APPROVAL"
