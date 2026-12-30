"""Real SQLite sessions exercise audit writes and SQL ownership projection.

PostgreSQL constraints and adapter integration run separately in tests/db.
"""

from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from svagrant_gateway.audit import EventType, References, record
from svagrant_gateway.db.models import (
    AuditEvent,
    ConsentRequest,
    ConsentRequestClaim,
    Service,
    Workflow,
)
from svagrant_gateway.delegation.repository import SqlTransaction
from svagrant_gateway.registry import load_registry

SINCE = datetime.now(UTC) - timedelta(days=1)


@pytest.fixture
def engine():
    database = create_engine("sqlite://")
    for model in (AuditEvent, Service, ConsentRequest, ConsentRequestClaim, Workflow):
        model.__table__.create(database)
    yield database
    database.dispose()


def test_PRIV_03_record_commits_or_rolls_back_with_real_session(engine):
    subject = uuid4()
    with Session(engine) as db:
        with db.begin():
            record(db, EventType.WORKFLOW_CREATED, subject_ref=subject)
        with pytest.raises(RuntimeError):
            with db.begin():
                record(db, EventType.CONSENT_APPROVED, subject_ref=subject)
                db.flush()
                raise RuntimeError("rollback")
        rows = list(db.scalars(select(AuditEvent)))
        assert [(row.event_type, row.subject_ref) for row in rows] == [
            ("WORKFLOW_CREATED", subject)
        ]


@pytest.mark.parametrize(
    "field", ["payload", "nonce", "token", "full_name", "error", "denial_code"]
)
def test_PRIV_03_record_signature_rejects_nonreference_keywords(engine, field):
    with Session(engine) as db, db.begin():
        with pytest.raises(TypeError):
            record(db, EventType.POLICY_DENIAL, **{field: "TEST_PRIVATE_value"})
        assert not list(db.scalars(select(AuditEvent)))


@pytest.mark.parametrize(
    "field",
    [
        "subject_ref",
        "agent_ref",
        "service_ref",
        "workflow_id",
        "operation_ref",
        "grant_id",
        "consent_request_id",
        "verification_request_id",
        "execution_id",
    ],
)
def test_PRIV_03_record_rejects_values_masquerading_as_references(engine, field):
    with Session(engine) as db, db.begin():
        with pytest.raises(ValueError, match="Invalid audit reference"):
            record(db, EventType.WORKFLOW_CREATED, **{field: "TEST_PRIVATE_value"})
        assert not list(db.scalars(select(AuditEvent)))


def test_PRIV_03_record_requires_closed_enum_and_existing_transaction(engine):
    with Session(engine) as db:
        with pytest.raises(ValueError, match="requires a transaction"):
            record(db, EventType.WORKFLOW_CREATED)
        with db.begin():
            with pytest.raises(ValueError, match="Invalid audit reference"):
                record(db, "arbitrary_event")


def test_PRIV_07_sql_activity_marks_a_demonstration_for_its_owner_only(engine):
    owner, other = uuid4(), uuid4()
    demonstration, ordinary = uuid4(), uuid4()
    with Session(engine) as db, db.begin():
        tx = SqlTransaction(db, {})
        for ref, flag in ((demonstration, True), (ordinary, False)):
            db.add(
                Workflow(
                    id=ref,
                    owner_ref=owner,
                    agent_ref=uuid4(),
                    state="ACTIVE",
                    expires_at=datetime.now(UTC),
                    demonstration=flag,
                )
            )
        for subject in (owner, other):
            for ref in (demonstration, ordinary, uuid4(), None):
                tx.audit(
                    EventType.WORKFLOW_CREATED,
                    References(subject_ref=subject, workflow_id=ref),
                )

        def marks(reader):
            rows = tx.activity(reader, since=SINCE, after=None, limit=50)
            assert len(rows) == 4
            return {row.workflow_id for row in rows if row.demonstration}

        assert marks(owner) == {demonstration}
        assert marks(other) == set()


def test_PRIV_07_sql_activity_filters_owner_and_joins_categories(engine):
    registry = load_registry(Path(__file__).resolve().parents[3] / "registry/services")
    services = {service.service_id: service for service in registry.public_list()}
    owner, other, workflow, consent_id = uuid4(), uuid4(), uuid4(), uuid4()
    now = datetime.now(UTC)
    with Session(engine) as db, db.begin():
        tx = SqlTransaction(db, services)
        tx.audit(
            EventType.WORKFLOW_CREATED,
            References(
                subject_ref=owner, service_id="demo-hospital", workflow_id=workflow
            ),
        )
        service_ref = db.scalar(
            select(Service.id).where(Service.service_id == "demo-hospital")
        )
        db.add(
            ConsentRequest(
                id=consent_id,
                subject_ref=owner,
                workflow_id=workflow,
                operation_ref=uuid4(),
                service_ref=service_ref,
                verifier_id="demo-hospital",
                purpose="patient_registration",
                policy_version="1.0.0",
                verifier_challenge_ref=uuid4(),
                state="APPROVED",
                issued_at=now,
                expires_at=now + timedelta(minutes=5),
            )
        )
        db.add(
            ConsentRequestClaim(consent_request_id=consent_id, claim_name="full_name")
        )
        tx.audit(
            EventType.CONSENT_APPROVED,
            References(
                subject_ref=owner,
                service_id="demo-hospital",
                workflow_id=workflow,
                consent_request_id=consent_id,
            ),
        )
        tx.audit(
            EventType.CONSENT_APPROVED,
            References(
                subject_ref=other,
                service_id="demo-hospital",
                workflow_id=uuid4(),
                consent_request_id=consent_id,
            ),
        )
        tx.audit(
            EventType.OPERATION_AUTHORIZED,
            References(
                subject_ref=owner,
                service_id="demo-hospital",
                workflow_id=workflow,
                consent_request_id=consent_id,
            ),
        )
    with Session(engine) as db:
        tx = SqlTransaction(db, services)
        own = tx.activity(owner, since=SINCE, after=None, limit=50)
        assert len(own) == 3
        assert {row.workflow_id for row in own} == {workflow}
        assert {row.service_id for row in own} == {"demo-hospital"}
        categories = {row.event_type: row.claim_categories for row in own}
        assert categories == {
            EventType.WORKFLOW_CREATED: (),
            EventType.CONSENT_APPROVED: ("full_name",),
            EventType.OPERATION_AUTHORIZED: (),
        }
        assert (
            tx.activity(other, since=SINCE, after=None, limit=50)[0].claim_categories
            == ()
        )
        assert tx.activity(uuid4(), since=SINCE, after=None, limit=50) == []
