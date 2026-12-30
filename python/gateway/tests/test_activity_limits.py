"""Citizen activity is a six-month read window, 50 per page, paged in the database.

The window only filters what is read. No audit row is deleted or rewritten, so the
hash chain stays intact (ADR-030).
"""

from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from delegation_support import MemoryDelegationRepository
from fastapi import FastAPI
from fastapi.testclient import TestClient
from privacy_support import marker_values
from sqlalchemy import create_engine, select
from sqlalchemy import event as sa_event
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from svagrant_gateway.audit import EventType, chain
from svagrant_gateway.audit.activity import HISTORY_WINDOW, MAX_PAGE
from svagrant_gateway.audit.events import event
from svagrant_gateway.audit.routes import install_audit_routes
from svagrant_gateway.auth import CitizenPrincipal, citizen_principal
from svagrant_gateway.db.models import (
    AuditEvent,
    ConsentRequest,
    ConsentRequestClaim,
    Service,
    Workflow,
)
from svagrant_gateway.delegation.repository import SqlTransaction
from svagrant_gateway.registry.errors import install_error_handler
from svagrant_gateway.registry.pagination import Paginator

NOW = datetime(2026, 12, 9, 12, 0, 0, tzinfo=UTC)
PATH = "/api/v1/citizen/activity"
MAX_WALK_PAGES = 100


class SqlBackend:
    """A real SQLite session over the production SqlTransaction."""

    def __init__(self) -> None:
        # One shared connection: the test client calls the route from another thread.
        self.engine = create_engine(
            "sqlite://",
            poolclass=StaticPool,
            connect_args={"check_same_thread": False},
        )
        for model in (
            AuditEvent,
            Service,
            ConsentRequest,
            ConsentRequestClaim,
            Workflow,
        ):
            model.__table__.create(self.engine)
        self.captured: list[str] = []

        @sa_event.listens_for(self.engine, "before_cursor_execute")
        def capture(_conn, _cursor, statement, *_rest):
            self.captured.append(statement)

    def add_consent_event(
        self, subject: UUID, when: datetime, claims: tuple[str, ...]
    ) -> UUID:
        """Insert a consent event whose request holds the given claim names."""
        consent_id = uuid4()
        with Session(self.engine) as db, db.begin():
            db.add(
                ConsentRequest(
                    id=consent_id,
                    subject_ref=subject,
                    workflow_id=uuid4(),
                    operation_ref=uuid4(),
                    service_ref=uuid4(),
                    verifier_id="demo-hospital",
                    purpose="book_appointment",
                    policy_version="1.0.0",
                    verifier_challenge_ref=uuid4(),
                    expires_at=when + timedelta(hours=1),
                )
            )
            db.add_all(
                ConsentRequestClaim(consent_request_id=consent_id, claim_name=name)
                for name in claims
            )
        return self.add(
            subject,
            when,
            event_type=EventType.CONSENT_REQUESTED,
            consent_request_id=consent_id,
        )

    def add(
        self,
        subject: UUID,
        when: datetime,
        row_id: UUID | None = None,
        *,
        event_type: EventType = EventType.WORKFLOW_CREATED,
        consent_request_id: UUID | None = None,
    ) -> UUID:
        """Insert one valid chained row at a chosen time."""
        with Session(self.engine) as db, db.begin():
            tail = db.execute(
                select(AuditEvent.chain_seq, AuditEvent.row_sha256)
                .order_by(AuditEvent.chain_seq.desc())
                .limit(1)
            ).first()
            row = AuditEvent(
                id=row_id or uuid4(),
                event_type=event_type.value,
                subject_ref=subject,
                consent_request_id=consent_request_id,
                occurred_at=when,
                chain_seq=1 if tail is None else tail.chain_seq + 1,
                prev_sha256=chain.GENESIS if tail is None else tail.row_sha256,
            )
            row.row_sha256 = chain.row_hash(row.prev_sha256, row)
            db.add(row)
            return row.id

    def transaction(self):
        from contextlib import contextmanager

        @contextmanager
        def scope():
            with Session(self.engine) as db, db.begin():
                yield SqlTransaction(db, {})

        return scope()

    def count(self) -> int:
        with Session(self.engine) as db:
            return len(list(db.scalars(select(AuditEvent.id))))

    def verify(self) -> chain.ChainResult:
        with Session(self.engine) as db:
            return chain.verify(db)

    def close(self) -> None:
        self.engine.dispose()


class MemoryBackend(MemoryDelegationRepository):
    """The in-memory store that route tests use; it must keep the same contract."""

    def add(self, subject: UUID, when: datetime, row_id: UUID | None = None) -> UUID:
        row = event(EventType.WORKFLOW_CREATED, subject_ref=subject)
        row.occurred_at = when
        if row_id:
            row.id = row_id
        self.audit_events.append(row)
        return row.id

    def count(self) -> int:
        return len(self.audit_events)

    def close(self) -> None:
        return None


@pytest.fixture(params=["sql", "memory"])
def backend(request):
    created = SqlBackend() if request.param == "sql" else MemoryBackend()
    yield created
    created.close()


class Harness:
    def __init__(self, backend) -> None:
        self.backend = backend
        self.clock = NOW
        self.citizen = uuid4()
        self.paginator = Paginator()
        app = FastAPI()
        install_error_handler(app)
        install_audit_routes(app, paginator=self.paginator)
        app.state.auth_clock = lambda: self.clock
        app.state.delegation_repository = backend
        app.dependency_overrides[citizen_principal] = lambda: CitizenPrincipal(
            self.citizen
        )
        self.client = TestClient(app)

    def get(self, **params):
        return self.client.get(PATH, params=params)

    def walk(self, limit: int) -> list[dict]:
        items: list[dict] = []
        cursor = None
        for _ in range(MAX_WALK_PAGES):
            params = {"limit": limit} | ({"cursor": cursor} if cursor else {})
            body = self.get(**params).json()
            items += body["items"]
            cursor = body["next_cursor"]
            if cursor is None:
                return items
        pytest.fail(f"the cursor chain did not end within {MAX_WALK_PAGES} pages")


@pytest.fixture
def harness(backend):
    return Harness(backend)


def stamps(items: list[dict]) -> list[str]:
    return [item["occurred_at"] for item in items]


def test_U5_51_events_give_a_full_page_then_a_last_page(harness):
    for index in range(51):
        harness.backend.add(harness.citizen, NOW - timedelta(minutes=index))
    first = harness.get(limit=50)
    assert first.status_code == 200
    assert first.headers["cache-control"] == "no-store"
    assert len(first.json()["items"]) == 50
    assert first.json()["next_cursor"] is not None
    second = harness.get(limit=50, cursor=first.json()["next_cursor"])
    assert len(second.json()["items"]) == 1
    assert second.json()["next_cursor"] is None
    everything = first.json()["items"] + second.json()["items"]
    assert len(set(stamps(everything))) == 51
    assert stamps(everything) == sorted(stamps(everything), reverse=True)


def test_U5_default_limit_is_20_and_the_bounds_are_one_to_fifty(harness):
    for index in range(60):
        harness.backend.add(harness.citizen, NOW - timedelta(minutes=index))
    assert len(harness.get().json()["items"]) == 20
    assert len(harness.get(limit=50).json()["items"]) == 50
    assert MAX_PAGE == 50
    for bad in (51, 0, 100, -1):
        response = harness.get(limit=bad)
        assert response.status_code == 422
        assert response.json()["error"]["code"] == "VALIDATION_ERROR"


def test_U5_window_is_183_days_read_only_and_moves_with_the_clock(harness):
    assert HISTORY_WINDOW == timedelta(days=183)
    edge = NOW - HISTORY_WINDOW
    harness.backend.add(harness.citizen, edge - timedelta(seconds=1))
    harness.backend.add(harness.citizen, edge)
    harness.backend.add(harness.citizen, NOW)
    seen = stamps(harness.get().json()["items"])
    assert len(seen) == 2
    assert (
        harness.get()
        .json()["items"][-1]["occurred_at"]
        .startswith(edge.strftime("%Y-%m-%dT%H:%M:%S"))
    )
    harness.clock = NOW + timedelta(days=1)
    assert len(harness.get().json()["items"]) == 1
    assert harness.backend.count() == 3


def test_U5_events_with_one_timestamp_page_by_id_descending_without_loss(harness):
    # Fixed ascending ids, so dropping the id tie-break reorders the result.
    ids = [harness.backend.add(harness.citizen, NOW, UUID(int=n)) for n in (1, 2, 3)]
    items = harness.walk(limit=1)
    assert len(items) == 3
    assert [item["occurred_at"] for item in items] == [items[0]["occurred_at"]] * 3
    # The public item has no id, so check the order through the repository.
    with harness.backend.transaction() as tx:
        rows = tx.activity(
            harness.citizen, since=NOW - HISTORY_WINDOW, after=None, limit=10
        )
    assert [row.id for row in rows] == sorted(ids, reverse=True)
    first = tx_page(harness, None, 1)
    second = tx_page(harness, (first[0].occurred_at, first[0].id), 1)
    third = tx_page(harness, (second[0].occurred_at, second[0].id), 1)
    assert [first[0].id, second[0].id, third[0].id] == sorted(ids, reverse=True)


def tx_page(harness, after, limit):
    with harness.backend.transaction() as tx:
        return tx.activity(
            harness.citizen, since=NOW - HISTORY_WINDOW, after=after, limit=limit
        )


def test_U5_sql_query_is_limited_in_the_database():
    sql = SqlBackend()
    try:
        owner = uuid4()
        for index in range(10):
            sql.add(owner, NOW - timedelta(minutes=index))
        sql.captured.clear()
        with sql.transaction() as tx:
            rows = tx.activity(owner, since=NOW - HISTORY_WINDOW, after=None, limit=2)
        assert len(rows) == 3
        selects = [s for s in sql.captured if "FROM audit_events" in s]
        assert selects and all("LIMIT" in s for s in selects)
        assert any("ORDER BY audit_events.occurred_at DESC" in s for s in selects)
    finally:
        sql.close()


def test_U5_claim_categories_are_read_once_for_the_page_not_per_row():
    sql = SqlBackend()
    try:
        owner = uuid4()
        for index in range(5):
            sql.add_consent_event(
                owner, NOW - timedelta(minutes=index), ("date_of_birth", "full_name")
            )
        sql.captured.clear()
        with sql.transaction() as tx:
            rows = tx.activity(owner, since=NOW - HISTORY_WINDOW, after=None, limit=5)
        assert [row.claim_categories for row in rows[:5]] == [
            ("date_of_birth", "full_name")
        ] * 5
        claim_queries = [s for s in sql.captured if "FROM consent_request_claims" in s]
        assert len(claim_queries) == 1
    finally:
        sql.close()


def first_cursor(harness) -> str:
    for index in range(3):
        harness.backend.add(harness.citizen, NOW - timedelta(minutes=index))
    return harness.get(limit=1).json()["next_cursor"]


def test_U5_cursor_from_another_citizen_is_refused(harness):
    cursor = first_cursor(harness)
    harness.citizen = uuid4()
    response = harness.get(cursor=cursor)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "VALIDATION_ERROR"


def test_U5_tampered_truncated_and_foreign_cursors_are_refused(harness):
    cursor = first_cursor(harness)
    flipped = cursor[:-1] + ("A" if cursor[-1] != "A" else "B")
    namespace = f"citizen.activity:{harness.citizen}"
    stamp = NOW.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    bad_payloads = [b"not-a-time|" + str(uuid4()).encode(), stamp.encode()]
    bad_payloads += [f"{stamp}|not-a-uuid".encode(), b"\xff\xfe"]
    sealed = [harness.paginator.seal(namespace, payload) for payload in bad_payloads]
    registry = harness.paginator.seal("services", b"service-key")
    for bad in [flipped, cursor[: len(cursor) // 2], "x.y", registry, *sealed]:
        response = harness.get(cursor=bad)
        assert response.status_code == 422, bad
        assert response.json()["error"]["code"] == "VALIDATION_ERROR"


def test_U5_cursor_payload_holds_only_a_time_and_an_id(harness):
    cursor = first_cursor(harness)
    raw = harness.paginator.open(f"citizen.activity:{harness.citizen}", cursor)
    text = raw.decode("utf-8")
    stamp, row_id = text.split("|")
    assert stamp.endswith("Z") and "." in stamp
    assert UUID(row_id)
    for name in EventType:
        assert name.value not in text
    assert "TEST_PRIV" not in text
    assert all(marker not in text for marker in marker_values())


def test_U5_another_citizen_never_sees_the_events(harness):
    owner = harness.citizen
    for index in range(5):
        harness.backend.add(owner, NOW - timedelta(minutes=index))
    harness.citizen = uuid4()
    assert harness.get().json() == {"items": [], "next_cursor": None}
    assert harness.walk(limit=1) == []
    harness.citizen = owner
    assert len(harness.walk(limit=2)) == 5


def test_U5_paging_deletes_nothing_and_leaves_the_chain_valid():
    sql = SqlBackend()
    try:
        harness = Harness(sql)
        for index in (0, 1, 2, 400, 500):
            sql.add(harness.citizen, NOW - timedelta(days=index))
        before = sql.count()
        assert len(harness.walk(limit=1)) == 3
        assert sql.count() == before == 5
        result = sql.verify()
        assert result.ok is True and result.count == 5
    finally:
        sql.close()


def test_U5_paginator_seal_and_open_round_trip_and_bind_the_namespace():
    paginator = Paginator()
    cursor = paginator.seal("a", b"payload")
    assert paginator.open("a", cursor) == b"payload"
    from svagrant_gateway.registry.errors import ApiError

    with pytest.raises(ApiError):
        paginator.open("b", cursor)
    with pytest.raises(ApiError):
        paginator.open("a", "garbage")
