"""AUTH-04 and CONS-09 DB integration: the invitation SQL methods on real PostgreSQL."""

import os
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text
from sqlalchemy.exc import DataError, IntegrityError
from sqlalchemy.orm import Session

from svagrant_gateway.db.models import Agent, Invitation, User
from svagrant_gateway.delegation.records import (
    InvitationRecord,
    OperationRecord,
    WorkflowRecord,
)
from svagrant_gateway.delegation.repository import SqlDelegationRepository
from svagrant_gateway.registry import load_registry

ROOT = Path(__file__).resolve().parents[4]
ATTENDANT = "demo-attendant"
ATTENDANT_OPERATION = "issue_attendant_pass"


@dataclass(frozen=True)
class World:
    repository: SqlDelegationRepository
    engine: object
    owner: UUID
    tara: UUID
    workflow: WorkflowRecord
    now: datetime


def _digest(label: str) -> str:
    return sha256(label.encode()).hexdigest()


def _invitation(world: World, **changes: object) -> InvitationRecord:
    record = InvitationRecord(
        uuid4(),
        world.workflow.id,
        world.owner,
        ATTENDANT,
        ATTENDANT_OPERATION,
        world.now,
        world.now + timedelta(minutes=30),
    )
    return replace(record, **changes)


def _branch(world: World, subject: UUID) -> OperationRecord:
    return OperationRecord(
        uuid4(),
        world.workflow.id,
        uuid4(),
        "invited_participant",
        subject,
        ATTENDANT,
        ATTENDANT_OPERATION,
        "1.0.0",
        "ACTIVE",
        world.workflow.expires_at,
    )


@contextmanager
def _world() -> Iterator[World]:
    url = os.environ.get("SVAGRANT_GATEWAY_TEST_DATABASE_URL")
    assert url, "SVAGRANT_GATEWAY_TEST_DATABASE_URL is required"
    schema = "invitation_test_" + uuid4().hex
    initial = create_engine(url, hide_parameters=True)
    try:
        with initial.begin() as connection:
            connection.exec_driver_sql(f"CREATE SCHEMA {schema}")
    finally:
        initial.dispose()
    engine = create_engine(
        url,
        hide_parameters=True,
        pool_size=5,
        connect_args={"options": f"-c search_path={schema}"},
    )
    registry = load_registry(ROOT / "registry/services")
    repository = SqlDelegationRepository(engine, registry.public_list())
    try:
        config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
        owner, tara, agent_id = uuid4(), uuid4(), uuid4()
        with Session(engine) as db, db.begin():
            db.add(User(id=owner, is_active=True))
            db.add(User(id=tara, is_active=True))
            db.add(Agent(id=agent_id, principal_ref=uuid4(), is_active=True))
        now = datetime.now(UTC)
        expires = now + timedelta(minutes=30)
        workflow = WorkflowRecord(uuid4(), owner, agent_id, "DRAFT", now, expires)
        owner_branch = OperationRecord(
            uuid4(),
            workflow.id,
            uuid4(),
            "workflow_owner",
            owner,
            "demo-hospital",
            "book_appointment",
            "1.0.0",
            "ACTIVE",
            expires,
        )
        with repository.transaction() as tx:
            tx.add_workflow(workflow, owner_branch)
        yield World(repository, engine, owner, tara, workflow, now)
    finally:
        repository.close()


def _insert_raw(world: World, **overrides: object) -> None:
    """Insert an Invitation row through the ORM, bypassing the repository mapping."""
    with world.repository.transaction() as tx:
        service_ref = tx._service_ref(ATTENDANT)
    values: dict[str, object] = {
        "id": uuid4(),
        "workflow_id": world.workflow.id,
        "inviter_ref": world.owner,
        "service_ref": service_ref,
        "operation": ATTENDANT_OPERATION,
        "issued_at": world.now,
        "expires_at": world.now + timedelta(minutes=30),
    }
    values.update(overrides)
    with Session(world.engine) as db, db.begin():
        db.add(Invitation(**values))
        db.flush()


def test_AUTH_04_invitation_round_trip_and_workflow_scoping() -> None:
    with _world() as world:
        invitation = _invitation(world)
        with world.repository.transaction() as tx:
            tx.add_invitation(invitation)
        with world.repository.transaction() as tx:
            stored = tx.invitation(invitation.id)
            assert stored == invitation
            assert stored.token_sha256 is None
            assert stored.appointment_ref is None
            assert stored.service_id == ATTENDANT
            assert stored.status(world.now) == "PENDING_OWNER_APPROVAL"
            assert tx.invitation(uuid4()) is None
            assert tx.invitations_for(world.workflow.id) == [invitation]
            assert tx.invitations_for(uuid4()) == []
        other = WorkflowRecord(
            uuid4(),
            world.owner,
            world.workflow.agent_ref,
            "DRAFT",
            world.now,
            world.workflow.expires_at,
        )
        other_branch = OperationRecord(
            uuid4(),
            other.id,
            uuid4(),
            "workflow_owner",
            world.owner,
            "demo-hospital",
            "book_appointment",
            "1.0.0",
            "ACTIVE",
            other.expires_at,
        )
        foreign = replace(_invitation(world), workflow_id=other.id)
        with world.repository.transaction() as tx:
            tx.add_workflow(other, other_branch)
            tx.add_invitation(foreign)
        with world.repository.transaction() as tx:
            assert [i.id for i in tx.invitations_for(world.workflow.id)] == [
                invitation.id
            ]
            assert [i.id for i in tx.invitations_for(other.id)] == [foreign.id]


def test_AUTH_04_reject_approve_and_lookup_by_token_hash() -> None:
    with _world() as world:
        rejected = _invitation(world)
        approved = _invitation(world)
        token = "plaintext-token-never-stored"
        digest = _digest(token)
        with world.repository.transaction() as tx:
            tx.add_invitation(rejected)
            tx.add_invitation(approved)
        with world.repository.transaction() as tx:
            tx.save_invitation(replace(rejected, revoked_at=world.now))
        with world.repository.transaction() as tx:
            stored = tx.invitation(rejected.id)
            assert stored.status(world.now) == "REJECTED"
            assert stored.token_sha256 is None
        appointment = uuid4()
        with world.repository.transaction() as tx:
            tx.save_invitation(replace(approved, appointment_ref=appointment))
        with world.repository.transaction() as tx:
            reserved = tx.invitation(approved.id)
            assert reserved.appointment_ref == appointment
            assert reserved.status(world.now) == "PENDING_OWNER_APPROVAL"
            assert tx.invitation_by_token(digest) is None
            tx.save_invitation(replace(reserved, token_sha256=digest))
        with world.repository.transaction() as tx:
            found = tx.invitation_by_token(digest)
            assert found.id == approved.id
            assert found.status(world.now) == "APPROVED"
            assert tx.invitation_by_token(_digest("unknown")) is None
        with world.engine.connect() as connection:
            rows = connection.execute(
                text("SELECT * FROM invitations WHERE id = :id"), {"id": approved.id}
            ).fetchall()
        assert len(rows) == 1
        for value in rows[0]:
            assert token not in str(value)
        assert digest in [str(value) for value in rows[0]]


def test_AUTH_04_invitation_expiry_is_derived_from_expires_at() -> None:
    with _world() as world:
        invitation = _invitation(world, expires_at=world.now - timedelta(minutes=1))
        with world.repository.transaction() as tx:
            tx.add_invitation(invitation)
        with world.repository.transaction() as tx:
            assert tx.invitation(invitation.id).status(world.now) == "EXPIRED"


def test_AUTH_04_accept_adds_participant_and_token_is_one_time() -> None:
    with _world() as world:
        invitation = _invitation(world)
        digest = _digest("one-time")
        with world.repository.transaction() as tx:
            tx.add_invitation(invitation)
            tx.save_invitation(
                replace(invitation, appointment_ref=uuid4(), token_sha256=digest)
            )
        branch = _branch(world, world.tara)
        with world.repository.transaction() as tx:
            assert tx.participant_refs(world.workflow.id) == frozenset({world.owner})
            current = tx.invitation_by_token(digest, lock=True)
            tx.add_branch(branch)
            tx.save_invitation(
                replace(
                    current,
                    subject_ref=world.tara,
                    participant_id=branch.participant_id,
                    accepted_at=world.now,
                )
            )
        with world.repository.transaction() as tx:
            assert tx.participant_refs(world.workflow.id) == frozenset(
                {world.owner, world.tara}
            )
            again = tx.invitation_by_token(digest)
            assert again.id == invitation.id
            assert again.subject_ref == world.tara
            assert again.participant_id == branch.participant_id
            assert again.status(world.now) == "ACCEPTED"
            # A different hash for the same row is a different lookup key, so the
            # first token cannot be mistaken for the second.
            replacement = _digest("replacement")
            tx.save_invitation(replace(again, token_sha256=replacement))
        with world.repository.transaction() as tx:
            assert tx.invitation_by_token(digest) is None
            assert tx.invitation_by_token(replacement).status(world.now) == "ACCEPTED"


def test_AUTH_07_FIX_MINOR_duplicate_operation_constraint() -> None:
    with _world() as world:
        first = _branch(world, world.tara)
        with world.repository.transaction() as tx:
            tx.add_branch(first)
        third = uuid4()
        with Session(world.engine) as db, db.begin():
            db.add(User(id=third, is_active=True))
        duplicate = _branch(world, third)
        with pytest.raises(IntegrityError) as error:
            with world.repository.transaction() as tx:
                tx.add_branch(duplicate)
        assert error.value.orig.diag.constraint_name == (
            "uq_workflow_operations_workflow_operation"
        )
        with world.repository.transaction() as tx:
            branches = tx.operations(world.workflow.id)
            assert len(branches) == 2
            assert [b.id for b in branches if b.operation == ATTENDANT_OPERATION] == [
                first.id
            ]
            assert third not in tx.participant_refs(world.workflow.id)


def test_CONS_09_invitation_grants_nothing() -> None:
    with _world() as world:
        invitation = _invitation(world)
        digest = _digest("grants-nothing")
        branch = _branch(world, world.tara)
        with world.repository.transaction() as tx:
            tx.add_invitation(invitation)
            tx.save_invitation(
                replace(invitation, appointment_ref=uuid4(), token_sha256=digest)
            )
        with world.repository.transaction() as tx:
            current = tx.invitation_by_token(digest, lock=True)
            tx.add_branch(branch)
            tx.save_invitation(
                replace(
                    current,
                    subject_ref=world.tara,
                    participant_id=branch.participant_id,
                    accepted_at=world.now,
                )
            )
        with world.repository.transaction() as tx:
            assert tx.open_grants(world.workflow.id, ATTENDANT_OPERATION) == []
            assert tx.open_grants(world.workflow.id, "book_appointment") == []
        with world.engine.connect() as connection:
            for table in (
                "delegation_grants",
                "consent_requests",
                "consent_request_claims",
                "verification_requests",
            ):
                count = connection.execute(text(f"SELECT count(*) FROM {table}"))
                assert count.scalar_one() == 0, table


def test_AUTH_04_invitation_constraints_reject_bad_rows() -> None:
    with _world() as world:
        for bad in ("A" * 64, "a" * 63, "g" * 64, "a" * 65):
            # VARCHAR(64) can reject overlong values before integrity constraints run.
            expected = (IntegrityError, DataError) if len(bad) == 65 else IntegrityError
            with pytest.raises(expected):
                _insert_raw(world, token_sha256=bad)
        digest = _digest("duplicate")
        _insert_raw(world, token_sha256=digest)
        with pytest.raises(IntegrityError):
            _insert_raw(world, token_sha256=digest)
        _insert_raw(world)
        _insert_raw(world)
        with pytest.raises(IntegrityError):
            _insert_raw(world, workflow_id=uuid4())
        with pytest.raises(IntegrityError):
            _insert_raw(world, inviter_ref=uuid4())
        with pytest.raises(IntegrityError):
            _insert_raw(world, service_ref=uuid4())
        with pytest.raises(IntegrityError):
            _insert_raw(world, participant_id=uuid4())
        with pytest.raises(IntegrityError):
            _insert_raw(world, subject_ref=uuid4())
        # VARCHAR(64) can reject overlong values before integrity constraints run.
        with pytest.raises((IntegrityError, DataError)):
            _insert_raw(world, operation="x" * 65)
        with pytest.raises(IntegrityError):
            _insert_raw(world, service_ref=None)
        with pytest.raises(IntegrityError):
            _insert_raw(world, operation=None)
        with world.repository.transaction() as tx:
            count = len(tx.invitations_for(world.workflow.id))
        assert count == 3


def test_AUTH_04_save_invitation_unknown_id_fails_loudly() -> None:
    with _world() as world:
        ghost = _invitation(world, token_sha256=_digest("ghost"))
        with pytest.raises(LookupError):
            with world.repository.transaction() as tx:
                tx.save_invitation(ghost)
        with world.repository.transaction() as tx:
            assert tx.invitation(ghost.id) is None
            assert tx.invitation_by_token(ghost.token_sha256) is None


def test_AUTH_04_concurrent_accepts_serialise_to_one_winner() -> None:
    with _world() as world:
        invitation = _invitation(world)
        digest = _digest("race")
        with world.repository.transaction() as tx:
            tx.add_invitation(invitation)
            tx.save_invitation(
                replace(invitation, appointment_ref=uuid4(), token_sha256=digest)
            )
        citizens = [uuid4() for _ in range(4)]
        with Session(world.engine) as db, db.begin():
            for citizen in citizens:
                db.add(User(id=citizen, is_active=True))

        def accept(citizen: UUID) -> bool:
            with world.repository.transaction() as tx:
                locked = tx.invitation_by_token(digest, lock=True)
                if locked.accepted_at is not None:
                    return False
                branch = _branch(world, citizen)
                tx.add_branch(branch)
                tx.save_invitation(
                    replace(
                        locked,
                        subject_ref=citizen,
                        participant_id=branch.participant_id,
                        accepted_at=datetime.now(UTC),
                    )
                )
                return True

        with ThreadPoolExecutor(max_workers=4) as executor:
            results = list(executor.map(accept, citizens))
        assert results.count(True) == 1
        winner = citizens[results.index(True)]
        with world.repository.transaction() as tx:
            stored = tx.invitation(invitation.id)
            assert stored.subject_ref == winner
            refs = tx.participant_refs(world.workflow.id)
            assert refs == frozenset({world.owner, winner})


def test_AUTH_04_concurrent_owner_decisions_serialise_to_one_winner() -> None:
    with _world() as world:
        invitation = _invitation(world)
        with world.repository.transaction() as tx:
            tx.add_invitation(invitation)
        digests = [_digest("decide-a"), _digest("decide-b")]

        def decide(digest: str) -> bool:
            with world.repository.transaction() as tx:
                locked = tx.invitation(invitation.id, lock=True)
                if locked.status(world.now) != "PENDING_OWNER_APPROVAL":
                    return False
                tx.save_invitation(
                    replace(locked, appointment_ref=uuid4(), token_sha256=digest)
                )
                return True

        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(decide, digests))
        assert results.count(True) == 1
        winner = digests[results.index(True)]
        with world.repository.transaction() as tx:
            assert tx.invitation(invitation.id).token_sha256 == winner
