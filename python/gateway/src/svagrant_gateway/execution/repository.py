"""SQL execution adapter; the reservation and result each commit atomically."""

from collections.abc import Iterable, Iterator
from contextlib import AbstractContextManager, contextmanager
from datetime import datetime
from typing import Protocol
from uuid import UUID

from sqlalchemy import Engine, func, select, update
from sqlalchemy.orm import Session, aliased

from svagrant_gateway.consent.records import VerificationRecord
from svagrant_gateway.consent.repository import (
    ConsentTransaction,
    SqlConsentTransaction,
)
from svagrant_gateway.db.models import (
    DelegationGrant,
    OperationExecution,
    Service,
    VerificationReceipt,
    VerificationRequest,
    WorkflowOperation,
)
from svagrant_gateway.delegation.records import GrantRecord, OperationRecord
from svagrant_gateway.delegation.repository import newest_first
from svagrant_gateway.receipts import VerifiedReceipt
from svagrant_gateway.registry.models import PublicService

from .records import BookingRecord, ExecutionRecord, Intent, ReceiptRecord


class ExecutionTransaction(ConsentTransaction, Protocol):
    def grant(self, grant_id: UUID, *, lock: bool = False) -> GrantRecord | None: ...
    def add_grant(self, grant: GrantRecord) -> None: ...
    def operation(
        self, operation_ref: UUID, *, lock: bool = False
    ) -> OperationRecord | None: ...
    def grants(self, operation_ref: UUID) -> list[GrantRecord]: ...
    def intent(self, operation_ref: UUID) -> Intent: ...
    def set_intent(self, operation_ref: UUID, intent: Intent) -> None: ...
    def grant_intent(self, grant_id: UUID) -> Intent: ...
    def bind_intent(self, grant_id: UUID, intent: Intent) -> None: ...
    def verification(
        self, ref: UUID, *, lock: bool = False
    ) -> VerificationRecord | None: ...
    def receipt(self, ref: UUID) -> ReceiptRecord | None: ...
    def receipts(self, operation_ref: UUID) -> list[ReceiptRecord]: ...
    def add_receipt(self, record: ReceiptRecord) -> None: ...
    def execution(self, ref: UUID, *, lock: bool = False) -> ExecutionRecord | None: ...
    def executions(self, grant_id: UUID) -> list[ExecutionRecord]: ...
    def citizen_bookings(
        self, subject_ref: UUID, *, after: tuple[datetime, UUID] | None, limit: int
    ) -> list[BookingRecord]:
        """Executions on this person's own branches; up to limit + 1 rows."""
        ...

    def add_execution(self, record: ExecutionRecord) -> None: ...
    def save_execution(self, record: ExecutionRecord) -> None: ...
    def cancel_execution(self, ref: UUID, now: datetime) -> bool:
        """Mark the booking cancelled; false when it already was."""
        ...

    def update_grant(
        self, ref: UUID, expected_state: str, state: str, now: datetime, count: int
    ) -> bool: ...


class ExecutionRepository(Protocol):
    def transaction(self) -> AbstractContextManager[ExecutionTransaction]: ...
    def close(self) -> None: ...


class SqlExecutionTransaction(SqlConsentTransaction):
    def grants(self, operation_ref: UUID) -> list[GrantRecord]:
        return [
            self._grant_record(row)
            for row in self.db.scalars(
                select(DelegationGrant)
                .where(DelegationGrant.operation_ref == operation_ref)
                .order_by(DelegationGrant.issued_at.desc(), DelegationGrant.id)
            )
        ]

    def intent(self, operation_ref: UUID) -> Intent:
        row = self.db.get(WorkflowOperation, operation_ref)
        if row is None:
            raise LookupError("operation")
        return Intent(row.intent_ref, row.intent_version)

    def set_intent(self, operation_ref: UUID, intent: Intent) -> None:
        self.db.execute(
            update(WorkflowOperation)
            .where(WorkflowOperation.id == operation_ref)
            .values(intent_ref=intent.ref, intent_version=intent.version)
        )

    def bind_intent(self, grant_id: UUID, intent: Intent) -> None:
        self.db.execute(
            update(DelegationGrant)
            .where(DelegationGrant.id == grant_id)
            .values(intent_ref=intent.ref, intent_version=intent.version)
        )

    def grant_intent(self, grant_id: UUID) -> Intent:
        row = self.db.get(DelegationGrant, grant_id)
        if row is None:
            raise LookupError("grant")
        return Intent(row.intent_ref, row.intent_version)

    def verification(
        self, ref: UUID, *, lock: bool = False
    ) -> VerificationRecord | None:
        query = select(VerificationRequest).where(VerificationRequest.id == ref)
        if lock:
            query = query.with_for_update().execution_options(populate_existing=True)
        row = self.db.scalar(query)
        return self.verification_for(row.consent_request_id) if row else None

    def _receipt(self, row: VerificationReceipt) -> ReceiptRecord:
        request = self.db.get(VerificationRequest, row.verification_request_id)
        if request is None:
            raise LookupError("verification")
        return ReceiptRecord(
            row.id,
            VerifiedReceipt(
                iss=row.issuer,
                aud=row.audience,
                jti=row.receipt_ref,
                iat=int(row.issued_at.timestamp()),
                exp=int(row.expires_at.timestamp()),
                workflow_id=row.workflow_id,
                consent_request_id=row.consent_request_id,
                verification_request_id=row.verification_request_id,
                challenge_ref=request.verifier_challenge_ref,
                operation=row.operation,
                service_subject_ref=row.service_subject_ref,
                policy_version=row.policy_version,
                verification_method=row.verification_method,
                assurance_level=row.assurance_level,
                result=row.result,
            ),
            row.subject_ref,
            row.token_sha256,
        )

    def receipt(self, ref: UUID) -> ReceiptRecord | None:
        row = self.db.scalar(
            select(VerificationReceipt).where(VerificationReceipt.receipt_ref == ref)
        )
        return self._receipt(row) if row else None

    def receipts(self, operation_ref: UUID) -> list[ReceiptRecord]:
        from svagrant_gateway.db.models import ConsentRequest

        rows = self.db.scalars(
            select(VerificationReceipt)
            .join(
                ConsentRequest,
                VerificationReceipt.consent_request_id == ConsentRequest.id,
            )
            .where(ConsentRequest.operation_ref == operation_ref)
        )
        return [self._receipt(row) for row in rows]

    def add_receipt(self, record: ReceiptRecord) -> None:
        r = record.receipt
        from datetime import UTC

        self.db.add(
            VerificationReceipt(
                id=record.id,
                verification_request_id=r.verification_request_id,
                receipt_ref=r.jti,
                workflow_id=r.workflow_id,
                consent_request_id=r.consent_request_id,
                subject_ref=record.subject_ref,
                service_subject_ref=r.service_subject_ref,
                service_ref=self._service_ref(r.iss),
                issuer=r.iss,
                audience=r.aud,
                operation=r.operation,
                policy_version=r.policy_version,
                verification_method=r.verification_method,
                assurance_level=r.assurance_level,
                result=r.result,
                token_sha256=record.token_sha256,
                issued_at=datetime.fromtimestamp(r.iat, UTC),
                expires_at=datetime.fromtimestamp(r.exp, UTC),
            )
        )
        self.db.flush()

    def _execution(self, row: OperationExecution) -> ExecutionRecord:
        return ExecutionRecord(
            row.id,
            row.operation_ref,
            row.grant_id,
            row.verification_receipt_id,
            row.idempotency_key,
            row.state,
            row.updated_at,
            row.service_result_ref,
            row.pass_code,
            row.cancelled_at,
        )

    def execution(self, ref: UUID, *, lock: bool = False) -> ExecutionRecord | None:
        query = select(OperationExecution).where(OperationExecution.id == ref)
        row = self.db.scalar(query.with_for_update() if lock else query)
        return self._execution(row) if row else None

    def executions(self, grant_id: UUID) -> list[ExecutionRecord]:
        return [
            self._execution(row)
            for row in self.db.scalars(
                select(OperationExecution).where(
                    OperationExecution.grant_id == grant_id
                )
            )
        ]

    def citizen_bookings(
        self, subject_ref: UUID, *, after: tuple[datetime, UUID] | None, limit: int
    ) -> list[BookingRecord]:
        visit = aliased(OperationExecution)
        branch = aliased(WorkflowOperation)
        cancelled = (
            select(func.max(visit.cancelled_at))
            .join(branch, visit.operation_ref == branch.id)
            .where(branch.workflow_id == WorkflowOperation.workflow_id)
            .correlate(WorkflowOperation)
            .scalar_subquery()
        )
        query = (
            select(
                OperationExecution,
                WorkflowOperation.workflow_id,
                Service.service_id,
                WorkflowOperation.operation,
                cancelled,
            )
            .join(
                WorkflowOperation,
                OperationExecution.operation_ref == WorkflowOperation.id,
            )
            .join(Service, WorkflowOperation.service_ref == Service.id)
            .where(WorkflowOperation.subject_ref == subject_ref)
        )
        page = newest_first(
            query, OperationExecution.created_at, OperationExecution.id, after, limit
        )
        return [
            BookingRecord(
                row.id,
                workflow_id,
                service_id,
                operation,
                row.state,
                row.service_result_ref,
                row.created_at,
                row.updated_at,
                None if ended else row.pass_code,
                ended,
            )
            for row, workflow_id, service_id, operation, ended in self.db.execute(page)
        ]

    def add_execution(self, record: ExecutionRecord) -> None:
        self.db.add(
            OperationExecution(
                id=record.id,
                operation_ref=record.operation_ref,
                grant_id=record.grant_id,
                verification_receipt_id=record.receipt_id,
                idempotency_key=record.idempotency_key,
                state=record.state,
                updated_at=record.updated_at,
                attempt_count=1,
            )
        )
        self.db.flush()

    def save_execution(self, record: ExecutionRecord) -> None:
        self.db.execute(
            update(OperationExecution)
            .where(OperationExecution.id == record.id)
            .values(
                state=record.state,
                updated_at=record.updated_at,
                service_result_ref=record.service_result_ref,
                pass_code=record.pass_code,
            )
        )

    def cancel_execution(self, ref: UUID, now: datetime) -> bool:
        return (
            self.db.scalar(
                update(OperationExecution)
                .where(
                    OperationExecution.id == ref,
                    OperationExecution.cancelled_at.is_(None),
                )
                .values(cancelled_at=now)
                .returning(OperationExecution.id)
            )
            is not None
        )

    def update_grant(
        self, ref: UUID, expected_state: str, state: str, now: datetime, count: int
    ) -> bool:
        return (
            self.db.scalar(
                update(DelegationGrant)
                .where(
                    DelegationGrant.id == ref, DelegationGrant.state == expected_state
                )
                .values(
                    state=state,
                    execution_count=count,
                    reserved_at=now if state == "RESERVED" else None,
                    consumed_at=now if state == "CONSUMED" else None,
                )
                .returning(DelegationGrant.id)
            )
            is not None
        )


class SqlExecutionRepository:
    def __init__(self, engine: Engine, services: Iterable[PublicService]) -> None:
        self.engine = engine
        self.services = {service.service_id: service for service in services}

    @contextmanager
    def transaction(self) -> Iterator[ExecutionTransaction]:
        with Session(self.engine) as db, db.begin():
            yield SqlExecutionTransaction(db, self.services)

    def close(self) -> None:
        self.engine.dispose()
