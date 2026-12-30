"""Execution test adapter with real locking and transaction rollback."""

from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
from threading import local
from uuid import UUID

from consent_support import (
    ConsentFixture,
    MemoryConsentRepository,
    MemoryConsentTransaction,
)
from delegation_support import newest

from svagrant_gateway.delegation.idempotency import IdempotencyStore
from svagrant_gateway.execution.client import Success, Unknown
from svagrant_gateway.execution.records import BookingRecord, Intent
from svagrant_gateway.idempotency import existing_claim
from svagrant_gateway.main import create_app


class MemoryExecutionTransaction(MemoryConsentTransaction):
    def grant(self, grant_id, *, lock=False):
        record = super().grant(grant_id, lock=lock)
        if self.store.on_grant_read:
            self.store.on_grant_read(record)
        return record

    def operation(self, ref, *, lock=False):
        record = super().operation(ref, lock=lock)
        if self.store.on_operation_read:
            self.store.on_operation_read(record, lock)
        return record

    def grants(self, operation_ref):
        return list(
            reversed(
                [
                    g
                    for g in self.store.grants.values()
                    if g.operation_ref == operation_ref
                ]
            )
        )

    def intent(self, operation_ref):
        return self.store.intents.get(operation_ref, Intent())

    def set_intent(self, operation_ref, intent):
        self.store.intents[operation_ref] = intent

    def bind_intent(self, grant_id, intent):
        self.store.grant_intents[grant_id] = intent

    def grant_intent(self, grant_id):
        return self.store.grant_intents.get(grant_id, Intent())

    def verification(self, ref, *, lock=False):
        return self.store.verifications.get(ref)

    def receipt(self, ref):
        return next(
            (r for r in self.store.receipt_rows.values() if r.receipt.jti == ref), None
        )

    def receipts(self, operation_ref):
        return [
            r
            for r in self.store.receipt_rows.values()
            if self.store.consents[r.receipt.consent_request_id].operation_ref
            == operation_ref
        ]

    def add_receipt(self, record):
        assert self.receipt(record.receipt.jti) is None
        assert not any(
            r.receipt.verification_request_id == record.receipt.verification_request_id
            for r in self.store.receipt_rows.values()
        )
        self.store.receipt_rows[record.id] = record

    def execution(self, ref, *, lock=False):
        return self.store.execution_rows.get(ref)

    def executions(self, grant_id):
        return [e for e in self.store.execution_rows.values() if e.grant_id == grant_id]

    def citizen_bookings(self, subject_ref, *, after, limit):
        # ExecutionRecord has no created_at; a test that needs one sets it here.
        created = getattr(self.store, "execution_created", {})
        rows = []
        for record in self.store.execution_rows.values():
            branch = self.store.operations[record.operation_ref]
            if branch.subject_ref != subject_ref:
                continue
            ended = max(
                (
                    item.cancelled_at
                    for item in self.store.execution_rows.values()
                    if item.cancelled_at is not None
                    and self.store.operations[item.operation_ref].workflow_id
                    == branch.workflow_id
                ),
                default=None,
            )
            rows.append(
                BookingRecord(
                    record.id,
                    branch.workflow_id,
                    branch.service_id,
                    branch.operation,
                    record.state,
                    record.service_result_ref,
                    created.get(record.id, record.updated_at),
                    record.updated_at,
                    None if ended else record.pass_code,
                    ended,
                )
            )
        return newest(
            rows, lambda row: (row.created_at, row.execution_id), after, limit
        )

    def add_execution(self, record):
        assert not any(
            e.idempotency_key == record.idempotency_key
            for e in self.store.execution_rows.values()
        )
        self.store.execution_rows[record.id] = record

    def save_execution(self, record):
        self.store.execution_rows[record.id] = record

    def cancel_execution(self, ref, now):
        record = self.store.execution_rows[ref]
        if record.cancelled_at is not None:
            return False
        self.store.execution_rows[ref] = replace(record, cancelled_at=now)
        return True

    def update_grant(self, ref, expected_state, state, now, count):
        current = self.store.grants.get(ref)
        if current is None or current.state != expected_state:
            return False
        self.store.grants[ref] = replace(
            self.store.grants[ref], state=state, execution_count=count
        )
        return True


class MemoryExecutionRepository(MemoryConsentRepository):
    def __init__(self):
        super().__init__()
        self.receipt_rows = {}
        self.execution_rows = {}
        self.intents = {}
        self.grant_intents = {}
        self._transactions = local()
        self.on_transaction_attempt = None
        self.on_grant_read = None
        self.on_operation_read = None

    @property
    def active_transactions(self):
        return getattr(self._transactions, "depth", 0)

    @contextmanager
    def transaction(self):
        if self.on_transaction_attempt:
            self.on_transaction_attempt()
        with self.lock:
            names = (
                "audit_events",
                "audit_service_ids",
                "workflows",
                "operations",
                "grants",
                "invitations",
                "consents",
                "verifications",
                "events",
                "receipt_rows",
                "execution_rows",
                "intents",
                "grant_intents",
            )
            before = {name: deepcopy(getattr(self, name)) for name in names}
            self._transactions.depth = self.active_transactions + 1
            try:
                yield MemoryExecutionTransaction(self)
            except BaseException:
                for name, value in before.items():
                    setattr(self, name, value)
                raise
            finally:
                self._transactions.depth -= 1


class FakeService:
    def __init__(self, repository):
        self.repository = repository
        self.calls = []
        self.status_calls = []
        self.result = Success(
            status="SUCCEEDED",
            service_result_ref=UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
        )
        self.status_result = Unknown()
        self.on_execute = None

    def execute(self, service, authorization, key):
        # This assertion detects dispatch before the reservation commits.
        assert self.repository.active_transactions == 0
        assert any(
            e.idempotency_key == key and e.state == "AUTHORIZED"
            for e in self.repository.execution_rows.values()
        )
        self.calls.append((service, authorization, key))
        if self.on_execute:
            self.on_execute()
        if isinstance(self.result, Exception):
            raise self.result
        return self.result

    def status(self, service, key):
        assert self.repository.active_transactions == 0
        self.status_calls.append((service, key))
        return self.status_result


class ExecutionFixture(ConsentFixture):
    def __init__(self):
        super().__init__()
        self.repository = MemoryExecutionRepository()
        self.repository.users |= {self.owner.user_id, self.other.user_id}
        self.service = FakeService(self.repository)

    def app(self):
        return create_app(
            auth_repository=self.auth.repository,
            auth_config=self.auth.config,
            auth_clock=self.auth.clock,
            delegation_repository=self.repository,
            consent_repository=self.repository,
            verifier_client=self.verifier,
            execution_repository=self.repository,
            service_client=self.service,
            idempotency_store=TimedMemoryIdempotency(self.auth.clock),
        )


class TimedMemoryIdempotency(IdempotencyStore):
    """Persistence adapter exercising the durable store's actual claim decision."""

    def __init__(self, clock):
        super().__init__()
        self.clock = clock
        self.rows = {}

    def claim(self, caller_ref, route, key, request_sha256):
        from svagrant_gateway.delegation.idempotency import Claim

        with self._lock:
            ref = (caller_ref, route, key)
            row = self.rows.get(ref)
            claim = (
                Claim("NEW")
                if row is None
                else existing_claim(
                    row[0], row[1], row[2], row[3], request_sha256, self.clock()
                )
            )
            if claim.outcome == "NEW":
                self.rows[ref] = (request_sha256, "IN_FLIGHT", None, self.clock())
            return claim

    def complete(self, caller_ref, route, key, resource_ref):
        with self._lock:
            ref = (caller_ref, route, key)
            digest, state, resource, created = self.rows[ref]
            if state == "IN_FLIGHT":
                self.rows[ref] = (digest, "COMPLETED", resource_ref, created)

    def release(self, caller_ref, route, key):
        self.complete(caller_ref, route, key, None)
