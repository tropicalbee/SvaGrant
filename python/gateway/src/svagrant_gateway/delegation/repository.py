"""Transactional persistence for workflows and grants; locks live in the adapter."""

from collections.abc import Iterable, Iterator
from contextlib import AbstractContextManager, contextmanager
from datetime import datetime
from typing import Protocol
from uuid import UUID, uuid4

from sqlalchemy import Engine, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from svagrant_gateway.audit import EventType, References, record
from svagrant_gateway.audit.activity import CATEGORY_EVENTS, Activity
from svagrant_gateway.audit.transactions import AuditTransaction
from svagrant_gateway.db.models import (
    AuditEvent,
    ConsentRequest,
    ConsentRequestClaim,
    DelegationGrant,
    Participant,
    Service,
    User,
    Workflow,
    WorkflowOperation,
)
from svagrant_gateway.registry.models import PublicService

from .records import GrantRecord, OperationRecord, WorkflowRecord

OPEN_GRANT_STATES = ("PROPOSED", "ACTIVE", "RESERVED")


class Transaction(AuditTransaction, Protocol):
    def user_exists(self, ref: UUID) -> bool: ...
    def workflow(
        self, workflow_id: UUID, *, lock: bool = False
    ) -> WorkflowRecord | None: ...
    def operations(self, workflow_id: UUID) -> list[OperationRecord]: ...
    def participant_refs(self, workflow_id: UUID) -> frozenset[UUID]: ...
    def grant(self, grant_id: UUID, *, lock: bool = False) -> GrantRecord | None: ...
    def open_grants(self, workflow_id: UUID, operation: str) -> list[GrantRecord]: ...
    def add_workflow(
        self, workflow: WorkflowRecord, operation: OperationRecord
    ) -> None: ...
    def add_grant(self, grant: GrantRecord) -> None: ...
    def set_workflow_state(self, workflow_id: UUID, state: str) -> None: ...
    def set_grant_state(
        self, grant_id: UUID, state: str, revoked_at: datetime | None = None
    ) -> None: ...


class DelegationRepository(Protocol):
    def transaction(self) -> AbstractContextManager[Transaction]: ...
    def close(self) -> None: ...


class SqlTransaction:
    def __init__(self, db: Session, services: dict[str, PublicService]) -> None:
        self.db = db
        self.services = services
        self._ids: dict[str, UUID] = {}
        self._names: dict[UUID, str] = {}

    def audit(self, event_type: EventType, refs: References) -> None:
        service_ref = self._service_ref(refs.service_id) if refs.service_id else None
        record(self.db, event_type, **refs.database_refs(service_ref))

    def activity(self, subject_ref: UUID) -> list[Activity]:
        rows = self.db.execute(
            select(AuditEvent, Service.service_id)
            .outerjoin(Service, AuditEvent.service_ref == Service.id)
            .where(AuditEvent.subject_ref == subject_ref)
        )
        result = []
        for row, service_id in rows:
            kind = EventType(row.event_type)
            claims = ()
            if kind in CATEGORY_EVENTS and row.consent_request_id is not None:
                claims = tuple(
                    sorted(
                        self.db.scalars(
                            select(ConsentRequestClaim.claim_name)
                            .join(
                                ConsentRequest,
                                ConsentRequest.id
                                == ConsentRequestClaim.consent_request_id,
                            )
                            .where(
                                ConsentRequest.id == row.consent_request_id,
                                ConsentRequest.subject_ref == subject_ref,
                            )
                        )
                    )
                )
            result.append(
                Activity(
                    row.id, kind, row.occurred_at, row.workflow_id, service_id, claims
                )
            )
        return result

    def _service_ref(self, service_id: str) -> UUID:
        if service_id not in self._ids:
            service = self.services[service_id]
            self.db.execute(
                insert(Service)
                .values(
                    id=uuid4(),
                    service_id=service.service_id,
                    verifier_id=service.service_id,
                    service_type=service.type[:32],
                    is_active=True,
                )
                .on_conflict_do_nothing(index_elements=["service_id"])
            )
            ref = self.db.scalar(
                select(Service.id).where(Service.service_id == service_id)
            )
            if ref is None:
                raise LookupError(service_id)
            self._ids[service_id] = ref
            self._names[ref] = service_id
        return self._ids[service_id]

    def _service_id(self, ref: UUID) -> str:
        if ref not in self._names:
            name = self.db.scalar(select(Service.service_id).where(Service.id == ref))
            if name is None:
                raise LookupError("service")
            self._names[ref] = name
            self._ids[name] = ref
        return self._names[ref]

    def user_exists(self, ref: UUID) -> bool:
        return (
            self.db.scalar(
                select(User.id).where(User.id == ref, User.is_active.is_(True))
            )
            is not None
        )

    def workflow(
        self, workflow_id: UUID, *, lock: bool = False
    ) -> WorkflowRecord | None:
        query = select(Workflow).where(Workflow.id == workflow_id)
        row = self.db.scalar(query.with_for_update() if lock else query)
        if row is None:
            return None
        return WorkflowRecord(
            row.id,
            row.owner_ref,
            row.agent_ref,
            row.state,
            row.created_at,
            row.expires_at,
        )

    def operations(self, workflow_id: UUID) -> list[OperationRecord]:
        rows = self.db.execute(
            select(WorkflowOperation, Participant.participant_role)
            .join(Participant, WorkflowOperation.participant_id == Participant.id)
            .where(WorkflowOperation.workflow_id == workflow_id)
            .order_by(WorkflowOperation.created_at, WorkflowOperation.id)
        ).all()
        return [
            OperationRecord(
                row.id,
                row.workflow_id,
                row.participant_id,
                role,
                row.subject_ref,
                self._service_id(row.service_ref),
                row.operation,
                row.policy_version,
                row.state,
                row.expires_at,
            )
            for row, role in rows
        ]

    def participant_refs(self, workflow_id: UUID) -> frozenset[UUID]:
        return frozenset(
            self.db.scalars(
                select(Participant.subject_ref).where(
                    Participant.workflow_id == workflow_id
                )
            )
        )

    def _grant_record(self, row: DelegationGrant) -> GrantRecord:
        assert row.operation_ref is not None and row.participant_id is not None
        return GrantRecord(
            row.id,
            row.subject_ref,
            row.agent_ref,
            row.workflow_id,
            row.operation_ref,
            row.participant_id,
            self._service_id(row.service_ref),
            row.operation,
            row.purpose,
            row.grant_type,
            row.policy_version,
            row.max_executions,
            row.execution_count,
            row.state,
            row.issued_at,
            row.expires_at,
            row.revoked_at,
        )

    def grant(self, grant_id: UUID, *, lock: bool = False) -> GrantRecord | None:
        query = select(DelegationGrant).where(DelegationGrant.id == grant_id)
        row = self.db.scalar(query.with_for_update() if lock else query)
        return self._grant_record(row) if row else None

    def open_grants(self, workflow_id: UUID, operation: str) -> list[GrantRecord]:
        rows = self.db.scalars(
            select(DelegationGrant).where(
                DelegationGrant.workflow_id == workflow_id,
                DelegationGrant.operation == operation,
                DelegationGrant.state.in_(OPEN_GRANT_STATES),
            )
        )
        return [self._grant_record(row) for row in rows]

    def add_workflow(
        self, workflow: WorkflowRecord, operation: OperationRecord
    ) -> None:
        service_ref = self._service_ref(operation.service_id)
        self.db.add(
            Workflow(
                id=workflow.id,
                owner_ref=workflow.owner_ref,
                agent_ref=workflow.agent_ref,
                state=workflow.state,
                created_at=workflow.created_at,
                expires_at=workflow.expires_at,
            )
        )
        self.db.flush()
        self.db.add(
            Participant(
                id=operation.participant_id,
                workflow_id=workflow.id,
                subject_ref=operation.subject_ref,
                participant_role=operation.participant_role,
                state="ACTIVE",
            )
        )
        self.db.flush()
        self.db.add(
            WorkflowOperation(
                id=operation.id,
                workflow_id=workflow.id,
                participant_id=operation.participant_id,
                subject_ref=operation.subject_ref,
                service_ref=service_ref,
                operation=operation.operation,
                policy_version=operation.policy_version,
                state=operation.state,
                expires_at=operation.expires_at,
            )
        )
        self.db.flush()

    def add_grant(self, grant: GrantRecord) -> None:
        self.db.add(
            DelegationGrant(
                id=grant.id,
                subject_ref=grant.subject_ref,
                agent_ref=grant.agent_ref,
                workflow_id=grant.workflow_id,
                operation_ref=grant.operation_ref,
                participant_id=grant.participant_id,
                service_ref=self._service_ref(grant.service_id),
                operation=grant.operation,
                purpose=grant.purpose,
                grant_type=grant.grant_type,
                policy_version=grant.policy_version,
                max_executions=grant.max_executions,
                execution_count=grant.execution_count,
                state=grant.state,
                issued_at=grant.issued_at,
                expires_at=grant.expires_at,
            )
        )
        self.db.flush()

    def set_workflow_state(self, workflow_id: UUID, state: str) -> None:
        self.db.execute(
            update(Workflow).where(Workflow.id == workflow_id).values(state=state)
        )

    def set_grant_state(
        self, grant_id: UUID, state: str, revoked_at: datetime | None = None
    ) -> None:
        values: dict[str, object] = {"state": state}
        if revoked_at is not None:
            values["revoked_at"] = revoked_at
        self.db.execute(
            update(DelegationGrant)
            .where(DelegationGrant.id == grant_id)
            .values(**values)
        )


class SqlDelegationRepository:
    def __init__(self, engine: Engine, services: Iterable[PublicService]) -> None:
        self.engine = engine
        self.services = {service.service_id: service for service in services}

    @contextmanager
    def transaction(self) -> Iterator[Transaction]:
        with Session(self.engine) as db, db.begin():
            yield SqlTransaction(db, self.services)

    def close(self) -> None:
        self.engine.dispose()
