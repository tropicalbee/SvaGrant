"""PRIV-08, PRIV-09: the production list queries over real SQLite sessions.

PostgreSQL constraints run separately in tests/db.
"""

from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from sqlalchemy import CheckConstraint, create_engine
from sqlalchemy.orm import Session

from svagrant_gateway.audit.activity import utc
from svagrant_gateway.db.models import (
    DelegationGrant,
    Invitation,
    OperationExecution,
    Participant,
    Service,
    Workflow,
    WorkflowOperation,
)
from svagrant_gateway.delegation.records import (
    INVITED_ROLE,
    OWNER_ROLE,
    WORKFLOW_DELEGATION,
    GrantRecord,
    InvitationRecord,
    OperationRecord,
    WorkflowRecord,
)
from svagrant_gateway.execution.repository import SqlExecutionTransaction
from svagrant_gateway.registry import load_registry

NOW = datetime(2026, 12, 9, 12, 0, 0, tzinfo=UTC)
LATER = NOW + timedelta(hours=1)
# Two rows share a timestamp, so the id tie-break decides their order.
TIMES = (NOW - timedelta(minutes=1), NOW, NOW)
OWNER, OTHER = uuid4(), uuid4()


@pytest.fixture
def engine(monkeypatch):
    # SQLite cannot parse the PostgreSQL regex check on invitations.
    table = Invitation.__table__
    monkeypatch.setattr(
        table,
        "constraints",
        {item for item in table.constraints if not isinstance(item, CheckConstraint)},
    )
    database = create_engine("sqlite://")
    for model in (
        Workflow,
        Participant,
        WorkflowOperation,
        DelegationGrant,
        OperationExecution,
        Service,
        Invitation,
    ):
        model.__table__.create(database)
    yield database
    database.dispose()


def services() -> dict:
    registry = load_registry(Path(__file__).resolve().parents[3] / "registry/services")
    return {item.service_id: item for item in registry.public_list()}


def branch(workflow_id: UUID, role: str, subject: UUID) -> OperationRecord:
    invited = role == INVITED_ROLE
    return OperationRecord(
        uuid4(),
        workflow_id,
        uuid4(),
        role,
        subject,
        "demo-attendant" if invited else "demo-hospital",
        "issue_attendant_pass" if invited else "book_appointment",
        "1.0.0",
        "ACTIVE",
        LATER,
    )


def seed(tx: SqlExecutionTransaction, subject: UUID, at: datetime) -> dict:
    """One row for every list, all belonging to one citizen."""
    workflow = WorkflowRecord(uuid4(), subject, uuid4(), "ACTIVE", at, LATER)
    own = branch(workflow.id, OWNER_ROLE, subject)
    tx.add_workflow(workflow, own)
    grant = GrantRecord(
        uuid4(),
        subject,
        workflow.agent_ref,
        workflow.id,
        own.id,
        own.participant_id,
        own.service_id,
        own.operation,
        "patient_registration",
        WORKFLOW_DELEGATION,
        "1.0.0",
        1,
        0,
        "ACTIVE",
        at,
        LATER,
    )
    tx.add_grant(grant)
    invitation = InvitationRecord(
        uuid4(),
        workflow.id,
        subject,
        "demo-attendant",
        "issue_attendant_pass",
        at,
        LATER,
    )
    tx.add_invitation(invitation)
    return {
        "workflows": workflow.id,
        "grants": grant.id,
        "invitations": invitation.id,
        "bookings": add_execution(tx, own.id, grant.id, at),
        "workflow": workflow,
    }


def add_execution(
    tx: SqlExecutionTransaction, operation_ref: UUID, grant_id: UUID, at: datetime
) -> UUID:
    row_id = uuid4()
    tx.db.add(
        OperationExecution(
            id=row_id,
            operation_ref=operation_ref,
            grant_id=grant_id,
            verification_receipt_id=uuid4(),
            idempotency_key=uuid4(),
            state="SUCCEEDED",
            service_result_ref=uuid4(),
            created_at=at,
            updated_at=at,
        )
    )
    tx.db.flush()
    return row_id


QUERIES: dict[str, tuple[str, Callable]] = {
    "workflows": ("citizen_workflows", lambda row: (row.created_at, row.id)),
    "grants": ("citizen_grants", lambda row: (row.issued_at, row.id)),
    "invitations": ("citizen_invitations", lambda row: (row.issued_at, row.id)),
    "bookings": ("citizen_bookings", lambda row: (row.created_at, row.execution_id)),
}


@pytest.mark.parametrize("name", QUERIES)
def test_PRIV_08_sql_list_filters_orders_and_pages_in_the_database(engine, name):
    method, position = QUERIES[name]
    with Session(engine) as db, db.begin():
        tx = SqlExecutionTransaction(db, services())
        mine = [(at, seed(tx, OWNER, at)[name]) for at in TIMES]
        theirs = {seed(tx, OTHER, at)[name] for at in TIMES}
    expected = [row_id for _, row_id in sorted(mine, reverse=True)]
    with Session(engine) as db:
        query = getattr(SqlExecutionTransaction(db, services()), method)
        rows = query(OWNER, after=None, limit=50)
        assert [position(row)[1] for row in rows] == expected
        assert {position(row)[1] for row in query(OTHER, after=None, limit=50)} == (
            theirs
        )
        assert query(uuid4(), after=None, limit=50) == []
        # limit + 1 rows come back, never the whole history.
        assert len(query(OWNER, after=None, limit=1)) == 2
        seen, after = [], None
        for _ in range(len(expected)):
            when, row_id = position(query(OWNER, after=after, limit=1)[0])
            seen.append(row_id)
            after = (utc(when), row_id)
        assert seen == expected
        assert query(OWNER, after=after, limit=1) == []


def test_PRIV_09_sql_participant_sees_the_workflow_but_not_the_owners_rows(engine):
    with Session(engine) as db, db.begin():
        tx = SqlExecutionTransaction(db, services())
        owned = seed(tx, OWNER, NOW)
        workflow = owned["workflow"]
        guest = branch(workflow.id, INVITED_ROLE, OTHER)
        tx.add_branch(guest)
        booking = add_execution(tx, guest.id, owned["grants"], NOW)
        invitation = tx.invitation(owned["invitations"])
        tx.save_invitation(replace(invitation, subject_ref=OTHER, accepted_at=NOW))
    with Session(engine) as db:
        tx = SqlExecutionTransaction(db, services())
        [seen] = tx.citizen_workflows(OTHER, after=None, limit=50)
        assert seen.id == workflow.id
        assert len(tx.operations_for([seen.id])) == 2
        assert tx.operations_for([]) == []
        assert [
            row.execution_id for row in tx.citizen_bookings(OTHER, after=None, limit=50)
        ] == [booking]
        assert [
            row.execution_id for row in tx.citizen_bookings(OWNER, after=None, limit=50)
        ] == [owned["bookings"]]
        assert tx.citizen_grants(OTHER, after=None, limit=50) == []
        assert [
            row.id for row in tx.citizen_invitations(OTHER, after=None, limit=50)
        ] == [owned["invitations"]]


def test_PRIV_09_sql_a_cancelled_visit_ends_every_booking_of_the_workflow(engine):
    with Session(engine) as db, db.begin():
        tx = SqlExecutionTransaction(db, services())
        owned = seed(tx, OWNER, NOW)
        workflow = owned["workflow"]
        [own] = tx.operations(workflow.id)
        guest = branch(workflow.id, INVITED_ROLE, OTHER)
        tx.add_branch(guest)
        booking = add_execution(tx, guest.id, owned["grants"], NOW)
        other_visit = seed(tx, OWNER, NOW)["workflow"]
        db.get(OperationExecution, booking).pass_code = "K7Q2"
        db.flush()
        assert tx.has_succeeded_execution(own.id)
        assert not tx.visit_cancelled(workflow.id)
        [seen] = tx.citizen_bookings(OTHER, after=None, limit=50)
        assert (seen.pass_code, seen.cancelled_at) == ("K7Q2", None)

        assert tx.cancel_execution(owned["bookings"], NOW) is True
        assert tx.cancel_execution(owned["bookings"], LATER) is False
    with Session(engine) as db:
        tx = SqlExecutionTransaction(db, services())
        assert tx.visit_cancelled(workflow.id)
        assert not tx.visit_cancelled(other_visit.id)
        assert not tx.has_succeeded_execution(own.id)
        [seen] = tx.citizen_bookings(OTHER, after=None, limit=50)
        assert seen.pass_code is None and utc(seen.cancelled_at) == NOW
        rows = tx.citizen_bookings(OWNER, after=None, limit=50)
        ended = {row.workflow_id: row.cancelled_at for row in rows}
        assert utc(ended[workflow.id]) == NOW and ended[other_visit.id] is None
        assert [item.id for item in tx.lock_invitations(workflow.id)] == [
            owned["invitations"]
        ]


def test_sql_a_demonstration_is_stored_and_left_out_of_the_visit_list(engine):
    with Session(engine) as db, db.begin():
        tx = SqlExecutionTransaction(db, services())
        normal = seed(tx, OWNER, NOW)["workflows"]
        demonstration = WorkflowRecord(
            uuid4(), OWNER, uuid4(), "ACTIVE", LATER, LATER, demonstration=True
        )
        tx.add_workflow(demonstration, branch(demonstration.id, OWNER_ROLE, OWNER))
    with Session(engine) as db:
        tx = SqlExecutionTransaction(db, services())
        assert tx.workflow(demonstration.id).demonstration is True
        assert tx.workflow(normal).demonstration is False
        listed = tx.citizen_workflows(OWNER, after=None, limit=50)
        assert [item.id for item in listed] == [normal]


def test_PRIV_09_sql_a_lookup_by_name_meets_the_live_branch_first(engine):
    with Session(engine) as db, db.begin():
        tx = SqlExecutionTransaction(db, services())
        workflow = seed(tx, OWNER, NOW)["workflow"]
        declined = replace(branch(workflow.id, INVITED_ROLE, OTHER), state="CANCELLED")
        again = replace(
            branch(workflow.id, INVITED_ROLE, OTHER),
            participant_id=declined.participant_id,
        )
        for item, at in ((declined, NOW), (again, LATER)):
            tx.add_branch(item)
            db.get(WorkflowOperation, item.id).created_at = at
    with Session(engine) as db:
        tx = SqlExecutionTransaction(db, services())
        same = [
            item.id
            for item in tx.operations(workflow.id)
            if item.operation == again.operation
        ]
        assert same == [again.id, declined.id]
