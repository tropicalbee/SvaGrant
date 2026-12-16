"""AUTH-12: real SQL predicate evidence only; PostgreSQL races live under db/."""

from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from svagrant_gateway.consent.repository import SqlConsentTransaction
from svagrant_gateway.db.models import ConsentRequest, WorkflowOperation


@pytest.mark.parametrize("kind", ["consent", "branch"])
def test_RACE_08_AUTH_12_sql_compare_and_set_refuses_stale_state(kind):
    engine = create_engine("sqlite+pysqlite:///:memory:")
    now = datetime.now(UTC)
    row_id = uuid4()
    try:
        # Only these predicates are under test; no FK or locking claim is made.
        WorkflowOperation.__table__.create(engine)
        ConsentRequest.__table__.create(engine)
        model = ConsentRequest if kind == "consent" else WorkflowOperation
        initial = "PENDING" if kind == "consent" else "AWAITING_VERIFICATION"
        fields = {
            "id": row_id,
            "workflow_id": uuid4(),
            "subject_ref": uuid4(),
            "service_ref": uuid4(),
            "policy_version": "1.0.0",
            "state": initial,
            "expires_at": now + timedelta(minutes=5),
        }
        if kind == "consent":
            fields.update(
                operation_ref=uuid4(),
                verifier_id="demo-hospital",
                purpose="patient_registration",
                verifier_challenge_ref=uuid4(),
                issued_at=now,
            )
        else:
            fields.update(participant_id=uuid4(), operation="book_appointment")
        with Session(engine) as db, db.begin():
            db.add(model(**fields))
        with Session(engine) as db, db.begin():
            tx = SqlConsentTransaction(db, {})
            change = (
                tx.set_consent_state if kind == "consent" else tx.set_operation_state
            )
            assert change(row_id, initial, "CANCELLED")
            assert not change(
                row_id,
                initial,
                "APPROVED" if kind == "consent" else "AWAITING_OPERATION_APPROVAL",
            )
            assert not change(uuid4(), initial, "CANCELLED")
            assert (
                db.scalar(select(model.state).where(model.id == row_id)) == "CANCELLED"
            )
            assert change(row_id, "CANCELLED", "EXPIRED")
        with Session(engine) as db:
            assert db.scalar(select(model.state).where(model.id == row_id)) == "EXPIRED"
    finally:
        engine.dispose()
