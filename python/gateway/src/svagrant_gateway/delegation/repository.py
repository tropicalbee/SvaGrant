"""Transactional persistence for workflows and grants; locks live in the adapter."""

from collections.abc import Iterable, Iterator
from contextlib import AbstractContextManager, contextmanager
from datetime import datetime
from typing import Protocol
from uuid import UUID, uuid4

from sqlalchemy import Engine, Select, and_, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import InstrumentedAttribute, Session

from svagrant_gateway.audit import EventType, References, chain, record
from svagrant_gateway.audit.activity import CATEGORY_EVENTS, Activity, utc
from svagrant_gateway.audit.transactions import AuditTransaction
from svagrant_gateway.db.models import (
    AuditEvent,
    ConsentRequest,
    ConsentRequestClaim,
    DelegationGrant,
    Invitation,
    OperationExecution,
    Participant,
    Service,
    User,
    VerificationReceipt,
    VerificationRequest,
    Workflow,
    WorkflowOperation,
)
from svagrant_gateway.registry.models import PublicService

from .records import GrantRecord, InvitationRecord, OperationRecord, WorkflowRecord

OPEN_GRANT_STATES = ("PROPOSED", "ACTIVE", "RESERVED")


def newest_first(
    query: Select,
    when: InstrumentedAttribute[datetime],
    row_id: InstrumentedAttribute[UUID],
    after: tuple[datetime, UUID] | None,
    limit: int,
) -> Select:
    """Keyset page by time then id, both descending; one extra row marks more."""
    if after is not None:
        moment = utc(after[0])
        query = query.where(or_(when < moment, and_(when == moment, row_id < after[1])))
    return query.order_by(when.desc(), row_id.desc()).limit(limit + 1)


class Transaction(AuditTransaction, Protocol):
    def user_exists(self, ref: UUID) -> bool: ...
    def user_is_guest(self, ref: UUID) -> bool:
        """A practice copy, ended or not."""
        ...

    def user_ended(self, ref: UUID, now: datetime) -> bool:
        """A practice copy whose day is over."""
        ...

    def verified_end(self, operation_ref: UUID) -> datetime | None:
        """Until when the newest good receipt of a branch, and its consent, last."""
        ...

    def approved_check(
        self, operation_ref: UUID
    ) -> tuple[datetime, str, datetime, str] | None:
        """The approved consent's end, then its verification's state, end and method."""
        ...

    def workflow(
        self, workflow_id: UUID, *, lock: bool = False
    ) -> WorkflowRecord | None: ...
    def operations(self, workflow_id: UUID) -> list[OperationRecord]: ...
    def operations_for(self, workflow_ids: list[UUID]) -> list[OperationRecord]: ...
    def citizen_workflows(
        self, subject_ref: UUID, *, after: tuple[datetime, UUID] | None, limit: int
    ) -> list[WorkflowRecord]:
        """Owned or taken part in; newest first, up to limit + 1 rows."""
        ...

    def citizen_grants(
        self, subject_ref: UUID, *, after: tuple[datetime, UUID] | None, limit: int
    ) -> list[GrantRecord]:
        """Grants this person is the subject of; up to limit + 1 rows."""
        ...

    def citizen_invitations(
        self, subject_ref: UUID, *, after: tuple[datetime, UUID] | None, limit: int
    ) -> list[InvitationRecord]:
        """Created or accepted by this person; up to limit + 1 rows."""
        ...

    def participant_refs(self, workflow_id: UUID) -> frozenset[UUID]: ...
    def audit_rows(self, workflow_id: UUID) -> list[dict]: ...
    def desk_tickets(self, operation_refs: list[UUID]) -> dict[UUID, str | None]:
        """The ticket of each branch's newest consent."""
        ...

    def grant(self, grant_id: UUID, *, lock: bool = False) -> GrantRecord | None: ...
    def open_grants(self, workflow_id: UUID, operation: str) -> list[GrantRecord]: ...
    def add_workflow(
        self, workflow: WorkflowRecord, operation: OperationRecord
    ) -> None: ...
    def add_grant(self, grant: GrantRecord) -> None: ...
    def add_branch(self, operation: OperationRecord) -> None: ...
    def has_succeeded_execution(self, operation_ref: UUID) -> bool:
        """A booking that still stands: succeeded and not cancelled."""
        ...

    def visit_cancelled(self, workflow_id: UUID) -> bool: ...
    def lock_invitations(self, workflow_id: UUID) -> list[InvitationRecord]:
        """Every invitation of the workflow, locked. Call before the workflow lock."""
        ...

    def invitation(
        self, invitation_id: UUID, *, lock: bool = False
    ) -> InvitationRecord | None: ...
    def invitation_by_token(
        self, token_sha256: str, *, lock: bool = False
    ) -> InvitationRecord | None: ...
    def invitations_for(self, workflow_id: UUID) -> list[InvitationRecord]: ...
    def add_invitation(self, invitation: InvitationRecord) -> None: ...
    def save_invitation(self, invitation: InvitationRecord) -> None: ...
    def set_workflow_state(self, workflow_id: UUID, state: str) -> None: ...
    def set_grant_state(
        self,
        grant_id: UUID,
        expected_state: str,
        state: str,
        revoked_at: datetime | None = None,
    ) -> bool: ...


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

    def audit_rows(self, workflow_id: UUID) -> list[dict]:
        rows = self.db.scalars(
            select(AuditEvent)
            .where(AuditEvent.workflow_id == workflow_id)
            .order_by(AuditEvent.chain_seq)
        )
        return [chain.public_row(row) for row in rows]

    def activity(
        self,
        subject_ref: UUID,
        *,
        since: datetime,
        after: tuple[datetime, UUID] | None,
        limit: int,
    ) -> list[Activity]:
        query = (
            select(AuditEvent, Service.service_id, Workflow.demonstration)
            .outerjoin(Service, AuditEvent.service_ref == Service.id)
            # Joined for the reader's own workflows only, so nobody else sees the mark.
            .outerjoin(
                Workflow,
                and_(
                    Workflow.id == AuditEvent.workflow_id,
                    Workflow.owner_ref == subject_ref,
                ),
            )
            .where(
                AuditEvent.subject_ref == subject_ref,
                AuditEvent.occurred_at >= utc(since),
            )
        )
        if after is not None:
            moment = utc(after[0])
            query = query.where(
                or_(
                    AuditEvent.occurred_at < moment,
                    and_(AuditEvent.occurred_at == moment, AuditEvent.id < after[1]),
                )
            )
        rows = self.db.execute(
            query.order_by(AuditEvent.occurred_at.desc(), AuditEvent.id.desc()).limit(
                limit + 1
            )
        ).all()
        # One query for the rows of this page only; the extra row is never returned.
        consent_ids = {
            row.consent_request_id
            for row, _, _ in rows[:limit]
            if EventType(row.event_type) in CATEGORY_EVENTS
            and row.consent_request_id is not None
        }
        names: dict[UUID, list[str]] = {}
        if consent_ids:
            for consent_id, claim in self.db.execute(
                select(
                    ConsentRequestClaim.consent_request_id,
                    ConsentRequestClaim.claim_name,
                )
                .join(
                    ConsentRequest,
                    ConsentRequest.id == ConsentRequestClaim.consent_request_id,
                )
                .where(
                    ConsentRequest.id.in_(consent_ids),
                    ConsentRequest.subject_ref == subject_ref,
                )
            ):
                names.setdefault(consent_id, []).append(claim)
        return [
            Activity(
                row.id,
                EventType(row.event_type),
                row.occurred_at,
                row.workflow_id,
                service_id,
                tuple(sorted(names.get(row.consent_request_id, ())))
                if EventType(row.event_type) in CATEGORY_EVENTS
                else (),
                bool(demonstration),
            )
            for row, service_id, demonstration in rows
        ]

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

    def user_is_guest(self, ref: UUID) -> bool:
        return (
            self.db.scalar(
                select(User.id).where(
                    User.id == ref, User.guest_expires_at.is_not(None)
                )
            )
            is not None
        )

    def user_ended(self, ref: UUID, now: datetime) -> bool:
        return (
            self.db.scalar(
                select(User.id).where(User.id == ref, User.guest_expires_at <= now)
            )
            is not None
        )

    def verified_end(self, operation_ref: UUID) -> datetime | None:
        rows = self.db.execute(
            select(VerificationReceipt.expires_at, ConsentRequest.expires_at)
            .join(
                ConsentRequest,
                VerificationReceipt.consent_request_id == ConsentRequest.id,
            )
            .where(
                ConsentRequest.operation_ref == operation_ref,
                VerificationReceipt.result == "VERIFIED",
            )
        )
        return max((min(receipt, consent) for receipt, consent in rows), default=None)

    def approved_check(
        self, operation_ref: UUID
    ) -> tuple[datetime, str, datetime, str] | None:
        row = self.db.execute(
            select(
                ConsentRequest.expires_at,
                VerificationRequest.state,
                VerificationRequest.expires_at,
                VerificationRequest.verification_method,
            )
            .join(
                VerificationRequest,
                VerificationRequest.consent_request_id == ConsentRequest.id,
            )
            .where(
                ConsentRequest.operation_ref == operation_ref,
                ConsentRequest.state == "APPROVED",
            )
            .order_by(ConsentRequest.issued_at.desc())
            .limit(1)
        ).first()
        return tuple(row) if row else None

    def workflow(
        self, workflow_id: UUID, *, lock: bool = False
    ) -> WorkflowRecord | None:
        query = select(Workflow).where(Workflow.id == workflow_id)
        row = self.db.scalar(query.with_for_update() if lock else query)
        return self._workflow_record(row) if row else None

    def _workflow_record(self, row: Workflow) -> WorkflowRecord:
        return WorkflowRecord(
            row.id,
            row.owner_ref,
            row.agent_ref,
            row.state,
            row.created_at,
            row.expires_at,
            row.demonstration,
        )

    def citizen_workflows(
        self, subject_ref: UUID, *, after: tuple[datetime, UUID] | None, limit: int
    ) -> list[WorkflowRecord]:
        takes_part = select(Participant.workflow_id).where(
            Participant.subject_ref == subject_ref
        )
        query = select(Workflow).where(
            or_(Workflow.owner_ref == subject_ref, Workflow.id.in_(takes_part)),
            Workflow.demonstration.is_(False),
        )
        page = newest_first(query, Workflow.created_at, Workflow.id, after, limit)
        return [self._workflow_record(row) for row in self.db.scalars(page)]

    def operations(self, workflow_id: UUID) -> list[OperationRecord]:
        return self.operations_for([workflow_id])

    def operations_for(self, workflow_ids: list[UUID]) -> list[OperationRecord]:
        rows = self.db.execute(
            select(WorkflowOperation, Participant.participant_role)
            .join(Participant, WorkflowOperation.participant_id == Participant.id)
            .where(WorkflowOperation.workflow_id.in_(workflow_ids))
            # Live branches first, so a lookup by operation name picks the live one.
            .order_by(
                WorkflowOperation.state == "CANCELLED",
                WorkflowOperation.created_at,
                WorkflowOperation.id,
            )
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

    def desk_tickets(self, operation_refs: list[UUID]) -> dict[UUID, str | None]:
        rows = self.db.execute(
            select(ConsentRequest.operation_ref, ConsentRequest.desk_ticket)
            .where(ConsentRequest.operation_ref.in_(operation_refs))
            .order_by(ConsentRequest.issued_at, ConsentRequest.id)
        )
        return {operation_ref: ticket for operation_ref, ticket in rows}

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

    def citizen_grants(
        self, subject_ref: UUID, *, after: tuple[datetime, UUID] | None, limit: int
    ) -> list[GrantRecord]:
        query = select(DelegationGrant).where(
            DelegationGrant.subject_ref == subject_ref
        )
        page = newest_first(
            query, DelegationGrant.issued_at, DelegationGrant.id, after, limit
        )
        return [self._grant_record(row) for row in self.db.scalars(page)]

    def citizen_invitations(
        self, subject_ref: UUID, *, after: tuple[datetime, UUID] | None, limit: int
    ) -> list[InvitationRecord]:
        query = select(Invitation).where(
            or_(
                Invitation.inviter_ref == subject_ref,
                Invitation.subject_ref == subject_ref,
            )
        )
        page = newest_first(query, Invitation.issued_at, Invitation.id, after, limit)
        return [self._invitation_record(row) for row in self.db.scalars(page)]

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
                demonstration=workflow.demonstration,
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

    def add_branch(self, operation: OperationRecord) -> None:
        """A planned branch in an existing workflow, with its participant if new."""
        service_ref = self._service_ref(operation.service_id)
        if self.db.get(Participant, operation.participant_id) is None:
            self.db.add(
                Participant(
                    id=operation.participant_id,
                    workflow_id=operation.workflow_id,
                    subject_ref=operation.subject_ref,
                    participant_role=operation.participant_role,
                    state="ACTIVE",
                )
            )
            self.db.flush()
        self.db.add(
            WorkflowOperation(
                id=operation.id,
                workflow_id=operation.workflow_id,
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

    def has_succeeded_execution(self, operation_ref: UUID) -> bool:
        return (
            self.db.scalar(
                select(OperationExecution.id).where(
                    OperationExecution.operation_ref == operation_ref,
                    OperationExecution.state == "SUCCEEDED",
                    OperationExecution.service_result_ref.is_not(None),
                    OperationExecution.cancelled_at.is_(None),
                )
            )
            is not None
        )

    def visit_cancelled(self, workflow_id: UUID) -> bool:
        return (
            self.db.scalar(
                select(OperationExecution.id)
                .join(
                    WorkflowOperation,
                    OperationExecution.operation_ref == WorkflowOperation.id,
                )
                .where(
                    WorkflowOperation.workflow_id == workflow_id,
                    OperationExecution.cancelled_at.is_not(None),
                )
                .limit(1)
            )
            is not None
        )

    def lock_invitations(self, workflow_id: UUID) -> list[InvitationRecord]:
        rows = self.db.scalars(
            select(Invitation)
            .where(Invitation.workflow_id == workflow_id)
            .order_by(Invitation.id)
            .with_for_update()
        )
        return [self._invitation_record(row) for row in rows]

    def _invitation_record(self, row: Invitation) -> InvitationRecord:
        return InvitationRecord(
            row.id,
            row.workflow_id,
            row.inviter_ref,
            self._service_id(row.service_ref),
            row.operation,
            row.issued_at,
            row.expires_at,
            row.appointment_ref,
            row.token_sha256,
            row.subject_ref,
            row.participant_id,
            row.accepted_at,
            row.revoked_at,
        )

    def invitation(
        self, invitation_id: UUID, *, lock: bool = False
    ) -> InvitationRecord | None:
        query = select(Invitation).where(Invitation.id == invitation_id)
        row = self.db.scalar(query.with_for_update() if lock else query)
        return self._invitation_record(row) if row else None

    def invitation_by_token(
        self, token_sha256: str, *, lock: bool = False
    ) -> InvitationRecord | None:
        query = select(Invitation).where(Invitation.token_sha256 == token_sha256)
        row = self.db.scalar(query.with_for_update() if lock else query)
        return self._invitation_record(row) if row else None

    def invitations_for(self, workflow_id: UUID) -> list[InvitationRecord]:
        rows = self.db.scalars(
            select(Invitation).where(Invitation.workflow_id == workflow_id)
        )
        return [self._invitation_record(row) for row in rows]

    def add_invitation(self, invitation: InvitationRecord) -> None:
        self.db.add(
            Invitation(
                id=invitation.id,
                workflow_id=invitation.workflow_id,
                inviter_ref=invitation.inviter_ref,
                service_ref=self._service_ref(invitation.service_id),
                operation=invitation.operation,
                issued_at=invitation.issued_at,
                expires_at=invitation.expires_at,
            )
        )
        self.db.flush()

    def save_invitation(self, invitation: InvitationRecord) -> None:
        result = self.db.execute(
            update(Invitation)
            .where(Invitation.id == invitation.id)
            .values(
                appointment_ref=invitation.appointment_ref,
                token_sha256=invitation.token_sha256,
                subject_ref=invitation.subject_ref,
                participant_id=invitation.participant_id,
                accepted_at=invitation.accepted_at,
                revoked_at=invitation.revoked_at,
            )
        )
        if result.rowcount == 0:
            raise LookupError("invitation not found")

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
        self,
        grant_id: UUID,
        expected_state: str,
        state: str,
        revoked_at: datetime | None = None,
    ) -> bool:
        values: dict[str, object] = {"state": state}
        if revoked_at is not None:
            values["revoked_at"] = revoked_at
        return (
            self.db.scalar(
                update(DelegationGrant)
                .where(
                    DelegationGrant.id == grant_id,
                    DelegationGrant.state == expected_state,
                )
                .values(**values)
                .returning(DelegationGrant.id)
            )
            is not None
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
