"""Transactional persistence for consents; row locks live in the SQL adapter."""

from collections.abc import Iterable, Iterator
from contextlib import AbstractContextManager, contextmanager
from datetime import datetime
from typing import Protocol
from uuid import UUID

from sqlalchemy import Engine, select, update
from sqlalchemy.orm import Session

from svagrant_gateway.audit.transactions import AuditTransaction
from svagrant_gateway.db.models import (
    ConsentEvent,
    ConsentRequest,
    ConsentRequestClaim,
    DelegationGrant,
    VerificationRequest,
    WorkflowOperation,
)
from svagrant_gateway.delegation.records import (
    GrantRecord,
    OperationRecord,
    WorkflowRecord,
)
from svagrant_gateway.delegation.repository import SqlTransaction
from svagrant_gateway.registry.models import PublicService

from .records import ConsentEventRecord, ConsentRecord, VerificationRecord


class ConsentTransaction(AuditTransaction, Protocol):
    def workflow(
        self, workflow_id: UUID, *, lock: bool = False
    ) -> WorkflowRecord | None: ...
    def operations(self, workflow_id: UUID) -> list[OperationRecord]: ...
    def participant_refs(self, workflow_id: UUID) -> frozenset[UUID]: ...
    def open_grants(self, workflow_id: UUID, operation: str) -> list[GrantRecord]: ...
    def grant(self, grant_id: UUID, *, lock: bool = False) -> GrantRecord | None: ...
    def operation(
        self, operation_ref: UUID, *, lock: bool = False
    ) -> OperationRecord | None: ...
    def set_operation_state(
        self, operation_id: UUID, expected_state: str, state: str
    ) -> bool: ...
    def consent(
        self, consent_id: UUID, *, lock: bool = False
    ) -> ConsentRecord | None: ...
    def consents_for_operation(self, operation_ref: UUID) -> list[ConsentRecord]: ...
    def pending_for_subject(
        self, subject_ref: UUID, now: datetime
    ) -> list[ConsentRecord]: ...
    def add_consent(
        self, consent: ConsentRecord, verification: VerificationRecord
    ) -> None: ...
    def set_consent_state(
        self, consent_id: UUID, expected_state: str, state: str
    ) -> bool: ...
    def set_ends(
        self,
        consent_id: UUID,
        consent_end: datetime,
        grant_id: UUID,
        grant_end: datetime,
    ) -> None: ...
    def user_ended(self, ref: UUID, now: datetime) -> bool: ...
    def set_desk_ticket(self, consent_id: UUID, ticket: str) -> None: ...
    def verification_for(self, consent_id: UUID) -> VerificationRecord | None: ...
    def set_verification_method(self, verification_id: UUID, method: str) -> None: ...
    def set_verification_state(
        self, verification_id: UUID, state: str, expires_at: datetime | None = None
    ) -> None: ...
    def event_exists(self, wallet_event_ref: UUID) -> bool: ...
    def add_event(self, event: ConsentEventRecord) -> None: ...


class ConsentRepository(Protocol):
    def transaction(self) -> AbstractContextManager[ConsentTransaction]: ...
    def close(self) -> None: ...


class SqlConsentTransaction(SqlTransaction):
    # Lock order: workflow, then branch, then grant, then consent.
    def operation(
        self, operation_ref: UUID, *, lock: bool = False
    ) -> OperationRecord | None:
        query = select(WorkflowOperation).where(WorkflowOperation.id == operation_ref)
        if lock:
            query = query.with_for_update().execution_options(populate_existing=True)
        row = self.db.scalar(query)
        return (
            next(
                (
                    op
                    for op in self.operations(row.workflow_id)
                    if op.id == operation_ref
                ),
                None,
            )
            if row
            else None
        )

    def set_operation_state(
        self, operation_id: UUID, expected_state: str, state: str
    ) -> bool:
        return (
            self.db.scalar(
                update(WorkflowOperation)
                .where(
                    WorkflowOperation.id == operation_id,
                    WorkflowOperation.state == expected_state,
                )
                .values(state=state)
                .returning(WorkflowOperation.id)
            )
            is not None
        )

    def _record(self, row: ConsentRequest) -> ConsentRecord:
        claims = tuple(
            sorted(
                self.db.scalars(
                    select(ConsentRequestClaim.claim_name).where(
                        ConsentRequestClaim.consent_request_id == row.id
                    )
                )
            )
        )
        operation = self.db.scalar(
            select(WorkflowOperation.operation).where(
                WorkflowOperation.id == row.operation_ref
            )
        )
        if operation is None:
            raise LookupError("operation")
        return ConsentRecord(
            row.id,
            row.subject_ref,
            row.workflow_id,
            row.operation_ref,
            self._service_id(row.service_ref),
            row.verifier_id,
            operation,
            row.purpose,
            row.policy_version,
            row.verifier_challenge_ref,
            row.state,
            row.issued_at,
            row.expires_at,
            claims,
            row.desk_ticket,
        )

    def consent(self, consent_id: UUID, *, lock: bool = False) -> ConsentRecord | None:
        query = select(ConsentRequest).where(ConsentRequest.id == consent_id)
        if lock:
            query = query.with_for_update().execution_options(populate_existing=True)
        row = self.db.scalar(query)
        return self._record(row) if row else None

    def consents_for_operation(self, operation_ref: UUID) -> list[ConsentRecord]:
        rows = self.db.scalars(
            select(ConsentRequest)
            .where(ConsentRequest.operation_ref == operation_ref)
            .order_by(ConsentRequest.issued_at, ConsentRequest.id)
        )
        return [self._record(row) for row in rows]

    def pending_for_subject(
        self, subject_ref: UUID, now: datetime
    ) -> list[ConsentRecord]:
        rows = self.db.scalars(
            select(ConsentRequest)
            .where(
                ConsentRequest.subject_ref == subject_ref,
                ConsentRequest.state.in_(("PENDING", "APPROVED")),
                ConsentRequest.expires_at > now,
            )
            .order_by(ConsentRequest.id)
        )
        return [self._record(row) for row in rows]

    def add_consent(
        self, consent: ConsentRecord, verification: VerificationRecord
    ) -> None:
        service_ref = self._service_ref(consent.service_id)
        self.db.add(
            ConsentRequest(
                id=consent.id,
                subject_ref=consent.subject_ref,
                workflow_id=consent.workflow_id,
                operation_ref=consent.operation_ref,
                service_ref=service_ref,
                verifier_id=consent.verifier_id,
                purpose=consent.purpose,
                policy_version=consent.policy_version,
                verifier_challenge_ref=consent.verifier_challenge_ref,
                state=consent.state,
                issued_at=consent.issued_at,
                expires_at=consent.expires_at,
            )
        )
        self.db.flush()
        for name in consent.claims:
            self.db.add(
                ConsentRequestClaim(consent_request_id=consent.id, claim_name=name)
            )
        self.db.add(
            VerificationRequest(
                id=verification.id,
                consent_request_id=consent.id,
                workflow_id=verification.workflow_id,
                subject_ref=verification.subject_ref,
                service_ref=service_ref,
                verifier_id=verification.verifier_id,
                verifier_challenge_ref=verification.verifier_challenge_ref,
                policy_version=verification.policy_version,
                operation=verification.operation,
                state=verification.state,
                verification_method=verification.verification_method,
                issued_at=verification.issued_at,
                expires_at=verification.expires_at,
            )
        )
        self.db.flush()

    def set_consent_state(
        self, consent_id: UUID, expected_state: str, state: str
    ) -> bool:
        return (
            self.db.scalar(
                update(ConsentRequest)
                .where(
                    ConsentRequest.id == consent_id,
                    ConsentRequest.state == expected_state,
                )
                .values(state=state)
                .returning(ConsentRequest.id)
            )
            is not None
        )

    def set_ends(
        self,
        consent_id: UUID,
        consent_end: datetime,
        grant_id: UUID,
        grant_end: datetime,
    ) -> None:
        self.db.execute(
            update(ConsentRequest)
            .where(ConsentRequest.id == consent_id)
            .values(expires_at=consent_end)
        )
        self.db.execute(
            update(DelegationGrant)
            .where(DelegationGrant.id == grant_id)
            .values(expires_at=grant_end)
        )

    def set_desk_ticket(self, consent_id: UUID, ticket: str) -> None:
        self.db.execute(
            update(ConsentRequest)
            .where(ConsentRequest.id == consent_id)
            .values(desk_ticket=ticket)
        )

    def verification_for(self, consent_id: UUID) -> VerificationRecord | None:
        row = self.db.scalar(
            select(VerificationRequest).where(
                VerificationRequest.consent_request_id == consent_id
            )
        )
        if row is None:
            return None
        return VerificationRecord(
            row.id,
            row.consent_request_id,
            row.workflow_id,
            row.subject_ref,
            self._service_id(row.service_ref),
            row.verifier_id,
            row.verifier_challenge_ref,
            row.policy_version,
            row.operation,
            row.state,
            row.issued_at,
            row.expires_at,
            row.verification_method,
        )

    def set_verification_method(self, verification_id: UUID, method: str) -> None:
        self.db.execute(
            update(VerificationRequest)
            .where(VerificationRequest.id == verification_id)
            .values(verification_method=method)
        )

    def set_verification_state(
        self, verification_id: UUID, state: str, expires_at: datetime | None = None
    ) -> None:
        values: dict[str, object] = {"state": state}
        if expires_at is not None:
            values["expires_at"] = expires_at
        self.db.execute(
            update(VerificationRequest)
            .where(VerificationRequest.id == verification_id)
            .values(**values)
        )

    def event_exists(self, wallet_event_ref: UUID) -> bool:
        return (
            self.db.scalar(
                select(ConsentEvent.id).where(
                    ConsentEvent.wallet_event_ref == wallet_event_ref
                )
            )
            is not None
        )

    def add_event(self, event: ConsentEventRecord) -> None:
        self.db.add(
            ConsentEvent(
                id=event.id,
                consent_request_id=event.consent_request_id,
                subject_ref=event.subject_ref,
                wallet_event_ref=event.wallet_event_ref,
                decision=event.decision,
                occurred_at=event.occurred_at,
            )
        )
        self.db.flush()


class SqlConsentRepository:
    def __init__(self, engine: Engine, services: Iterable[PublicService]) -> None:
        self.engine = engine
        self.services = {service.service_id: service for service in services}

    @contextmanager
    def transaction(self) -> Iterator[ConsentTransaction]:
        with Session(self.engine) as db, db.begin():
            yield SqlConsentTransaction(db, self.services)

    def close(self) -> None:
        self.engine.dispose()
