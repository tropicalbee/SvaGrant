"""AUTH-01 / CONS-09 / PRIV-06 on real PostgreSQL: the Phase 8 gateway columns.

Guests, the partial unique branch index, stored codes and recorded calls.
"""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
from uuid import uuid4

from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from test_AUTH_invitation_repository import _branch, _world

from svagrant_gateway.auth.repository import SqlAuthRepository
from svagrant_gateway.db.models import User, WorkflowOperation
from svagrant_gateway.trace import CallRecord, SqlCallRepository


def test_AUTH_01_one_guest_per_account_under_a_race() -> None:
    with _world() as world:
        auth = SqlAuthRepository(world.engine)
        account, ends = uuid4(), world.now + timedelta(hours=24)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: auth.ensure_guest(account, ends), [1, 2]))
        assert sorted(made for _, made in results) == [False, True]
        first, second = (user for user, _ in results)
        assert first == second and first.guest_expires_at == ends
        assert first.calendar_ref is not None
        assert auth.user(first.ref) == first


def test_CONS_09_two_live_branches_collide_and_a_cancelled_one_does_not() -> None:
    with _world() as world:
        others = [uuid4(), uuid4()]
        with world.repository.transaction() as tx:
            for ref in others:
                tx.db.add(User(id=ref, is_active=True))

        def add(subject) -> bool:
            try:
                with world.repository.transaction() as tx:
                    tx.add_branch(_branch(world, subject))
                return True
            except IntegrityError:
                return False

        with ThreadPoolExecutor(max_workers=2) as pool:
            assert sorted(pool.map(add, others)) == [False, True]
        with world.repository.transaction() as tx:
            (live,) = [
                item
                for item in tx.operations(world.workflow.id)
                if item.subject_ref in others
            ]
            assert tx.db.execute(_cancel(live.id)).rowcount == 1
        assert add(world.tara)
        with world.repository.transaction() as tx:
            branches = tx.operations(world.workflow.id)
            assert branches[-1].id == live.id and branches[-1].state == "CANCELLED"


def _cancel(operation_ref):
    return (
        update(WorkflowOperation)
        .where(WorkflowOperation.id == operation_ref)
        .values(state="CANCELLED")
    )


def test_PRIV_06_recorded_calls_round_trip_and_stop_at_the_cap() -> None:
    with _world() as world:
        calls = SqlCallRepository(world.engine)
        record = CallRecord(
            world.workflow.id,
            world.now,
            "agent",
            "execute_operation",
            "POST /api/v1/operations/execute",
            409,
            "CONFLICT",
            {"workflow_id": str(world.workflow.id)},
            {"error": {"code": "CONFLICT"}},
            "rule",
            ((11, 16),),
        )
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(calls.add, [record] * 201))
        stored = calls.calls(world.workflow.id)
        assert len(stored) == 200
        assert replace(stored[0], id=None, at=world.now) == record
