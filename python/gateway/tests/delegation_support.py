"""Test-only in-memory repository; production rules, routes and policy always run."""

import secrets
from collections.abc import Iterator
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from threading import RLock
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from auth_support import AuthFixture

from svagrant_gateway.audit import EventType, References, chain
from svagrant_gateway.audit.activity import CATEGORY_EVENTS, Activity, utc
from svagrant_gateway.audit.events import event
from svagrant_gateway.auth.config import AgentRecord
from svagrant_gateway.auth.principals import digest
from svagrant_gateway.auth.repository import Identity
from svagrant_gateway.delegation.idempotency import IdempotencyStore
from svagrant_gateway.delegation.records import (
    GrantRecord,
    InvitationRecord,
    OperationRecord,
    WorkflowRecord,
)
from svagrant_gateway.delegation.repository import OPEN_GRANT_STATES
from svagrant_gateway.main import create_app
from svagrant_gateway.policy import PolicyEngine, load_policies
from svagrant_gateway.registry import load_registry

ROOT = Path(__file__).resolve().parents[3]


def newest(rows: list, position, after, limit: int) -> list:
    """The SQL keyset order: time then id, descending, up to limit + 1 rows."""
    ordered = sorted(rows, key=position, reverse=True)
    if after is not None:
        ordered = [row for row in ordered if position(row) < after]
    return ordered[: limit + 1]


class MemoryTransaction:
    def __init__(self, store: "MemoryDelegationRepository") -> None:
        self.store = store

    def audit(self, event_type: EventType, refs: References) -> None:
        service_ref = uuid5(NAMESPACE_URL, refs.service_id) if refs.service_id else None
        if service_ref:
            self.store.audit_service_ids[service_ref] = refs.service_id
        self.store.audit_events.append(
            event(event_type, **refs.database_refs(service_ref))
        )

    def audit_rows(self, workflow_id: UUID) -> list[dict]:
        return [
            chain.public_row(row)
            for row in self.store.audit_events
            if row.workflow_id == workflow_id
        ]

    def activity(
        self, subject_ref: UUID, *, since: datetime, after, limit: int
    ) -> list[Activity]:
        result = []
        ordered = sorted(
            self.store.audit_events,
            key=lambda item: (utc(item.occurred_at), item.id),
            reverse=True,
        )
        for row in ordered:
            moment = utc(row.occurred_at)
            if row.subject_ref != subject_ref or moment < utc(since):
                continue
            if after is not None and (moment, row.id) >= (utc(after[0]), after[1]):
                continue
            kind = EventType(row.event_type)
            consent = getattr(self.store, "consents", {}).get(row.consent_request_id)
            claims = (
                consent.claims
                if (
                    kind in CATEGORY_EVENTS
                    and consent is not None
                    and consent.subject_ref == subject_ref
                )
                else ()
            )
            workflow = self.store.workflows.get(row.workflow_id)
            result.append(
                Activity(
                    row.id,
                    kind,
                    row.occurred_at,
                    row.workflow_id,
                    self.store.audit_service_ids.get(row.service_ref),
                    claims,
                    workflow is not None
                    and workflow.demonstration
                    and workflow.owner_ref == subject_ref,
                )
            )
        return result[: limit + 1]

    def user_exists(self, ref: UUID) -> bool:
        return ref in self.store.users

    def user_is_guest(self, ref: UUID) -> bool:
        return ref in self.store.guest_ends

    def user_ended(self, ref: UUID, now: datetime) -> bool:
        end = self.store.guest_ends.get(ref)
        return end is not None and end <= now

    def verified_end(self, operation_ref: UUID) -> datetime | None:
        consents = getattr(self.store, "consents", {})
        ends = [
            min(
                datetime.fromtimestamp(row.receipt.exp, UTC),
                consents[row.receipt.consent_request_id].expires_at,
            )
            for row in getattr(self.store, "receipt_rows", {}).values()
            if row.receipt.result == "VERIFIED"
            and consents[row.receipt.consent_request_id].operation_ref == operation_ref
        ]
        return max(ends, default=None)

    def approved_check(
        self, operation_ref: UUID
    ) -> tuple[datetime, str, datetime, str] | None:
        checks = [
            (consent, verification)
            for verification in getattr(self.store, "verifications", {}).values()
            for consent in [self.store.consents[verification.consent_request_id]]
            if consent.operation_ref == operation_ref and consent.state == "APPROVED"
        ]
        if not checks:
            return None
        consent, verification = max(checks, key=lambda pair: pair[0].issued_at)
        return (
            consent.expires_at,
            verification.state,
            verification.expires_at,
            verification.verification_method,
        )

    def workflow(
        self, workflow_id: UUID, *, lock: bool = False
    ) -> WorkflowRecord | None:
        if lock:
            self.store.locked_rows.append(("workflow", workflow_id))
        return self.store.workflows.get(workflow_id)

    def operations(self, workflow_id: UUID) -> list[OperationRecord]:
        return self.operations_for([workflow_id])

    def operations_for(self, workflow_ids: list[UUID]) -> list[OperationRecord]:
        return sorted(
            (
                item
                for item in self.store.operations.values()
                if item.workflow_id in workflow_ids
            ),
            key=lambda item: item.state == "CANCELLED",
        )

    def citizen_workflows(
        self, subject_ref: UUID, *, after, limit: int
    ) -> list[WorkflowRecord]:
        takes_part = {
            item.workflow_id
            for item in self.store.operations.values()
            if item.subject_ref == subject_ref
        }
        own = [
            item
            for item in self.store.workflows.values()
            if (item.owner_ref == subject_ref or item.id in takes_part)
            and not item.demonstration
        ]
        return newest(own, lambda item: (item.created_at, item.id), after, limit)

    def citizen_grants(
        self, subject_ref: UUID, *, after, limit: int
    ) -> list[GrantRecord]:
        own = [
            item
            for item in self.store.grants.values()
            if item.subject_ref == subject_ref
        ]
        return newest(own, lambda item: (item.issued_at, item.id), after, limit)

    def citizen_invitations(
        self, subject_ref: UUID, *, after, limit: int
    ) -> list[InvitationRecord]:
        own = [
            item
            for item in self.store.invitations.values()
            if subject_ref in (item.inviter_ref, item.subject_ref)
        ]
        return newest(own, lambda item: (item.issued_at, item.id), after, limit)

    def desk_tickets(self, operation_refs: list[UUID]) -> dict[UUID, str | None]:
        consents = sorted(
            getattr(self.store, "consents", {}).values(),
            key=lambda item: (item.issued_at, item.id),
        )
        return {
            item.operation_ref: item.desk_ticket
            for item in consents
            if item.operation_ref in operation_refs
        }

    def participant_refs(self, workflow_id: UUID) -> frozenset[UUID]:
        return frozenset(item.subject_ref for item in self.operations(workflow_id))

    def grant(self, grant_id: UUID, *, lock: bool = False) -> GrantRecord | None:
        if lock:
            self.store.locked_rows.append(("grant", grant_id))
        return self.store.grants.get(grant_id)

    def open_grants(self, workflow_id: UUID, operation: str) -> list[GrantRecord]:
        return [
            item
            for item in self.store.grants.values()
            if item.workflow_id == workflow_id
            and item.operation == operation
            and item.state in OPEN_GRANT_STATES
        ]

    def add_workflow(
        self, workflow: WorkflowRecord, operation: OperationRecord
    ) -> None:
        self.store.workflows[workflow.id] = workflow
        self.store.operations[operation.id] = operation

    def add_grant(self, grant: GrantRecord) -> None:
        self.store.grants[grant.id] = grant

    def add_branch(self, operation: OperationRecord) -> None:
        self.store.operations[operation.id] = operation

    def has_succeeded_execution(self, operation_ref: UUID) -> bool:
        return any(
            item.operation_ref == operation_ref
            and item.state == "SUCCEEDED"
            and item.service_result_ref is not None
            and item.cancelled_at is None
            for item in getattr(self.store, "execution_rows", {}).values()
        )

    def visit_cancelled(self, workflow_id: UUID) -> bool:
        return any(
            item.cancelled_at is not None
            and self.store.operations[item.operation_ref].workflow_id == workflow_id
            for item in getattr(self.store, "execution_rows", {}).values()
        )

    def lock_invitations(self, workflow_id: UUID) -> list[InvitationRecord]:
        return self.invitations_for(workflow_id)

    def invitation(
        self, invitation_id: UUID, *, lock: bool = False
    ) -> InvitationRecord | None:
        return self.store.invitations.get(invitation_id)

    def invitation_by_token(
        self, token_sha256: str, *, lock: bool = False
    ) -> InvitationRecord | None:
        return next(
            (
                item
                for item in self.store.invitations.values()
                if item.token_sha256 == token_sha256
            ),
            None,
        )

    def invitations_for(self, workflow_id: UUID) -> list[InvitationRecord]:
        return [
            item
            for item in self.store.invitations.values()
            if item.workflow_id == workflow_id
        ]

    def add_invitation(self, invitation: InvitationRecord) -> None:
        self.store.invitations[invitation.id] = invitation

    def save_invitation(self, invitation: InvitationRecord) -> None:
        if invitation.id not in self.store.invitations:
            raise LookupError(f"unknown invitation {invitation.id}")
        self.store.invitations[invitation.id] = invitation

    def set_workflow_state(self, workflow_id: UUID, state: str) -> None:
        self.store.workflows[workflow_id] = replace(
            self.store.workflows[workflow_id], state=state
        )

    def set_grant_state(
        self,
        grant_id: UUID,
        expected_state: str,
        state: str,
        revoked_at: datetime | None = None,
    ) -> bool:
        current = self.store.grants.get(grant_id)
        if current is None or current.state != expected_state:
            return False
        self.store.grants[grant_id] = replace(
            self.store.grants[grant_id],
            state=state,
            revoked_at=revoked_at or self.store.grants[grant_id].revoked_at,
        )
        return True


class MemoryDelegationRepository:
    def __init__(self) -> None:
        self.users: set[UUID] = set()
        self.guest_ends: dict[UUID, datetime] = {}
        self.workflows: dict[UUID, WorkflowRecord] = {}
        self.operations: dict[UUID, OperationRecord] = {}
        self.grants: dict[UUID, GrantRecord] = {}
        self.invitations: dict[UUID, InvitationRecord] = {}
        self.audit_events = []
        self.audit_service_ids = {}
        self.locked_rows: list[tuple[str, UUID]] = []
        self.lock = RLock()
        self.closed = False

    @contextmanager
    def transaction(self) -> Iterator[MemoryTransaction]:
        with self.lock:
            names = (
                "users",
                "workflows",
                "operations",
                "grants",
                "invitations",
                "audit_events",
                "audit_service_ids",
            )
            previous = {name: deepcopy(getattr(self, name)) for name in names}
            try:
                yield MemoryTransaction(self)
            except BaseException:
                for name, value in previous.items():
                    setattr(self, name, value)
                raise

    def close(self) -> None:
        self.closed = True


@dataclass
class Citizen:
    wallet_account: UUID
    user_id: UUID


class DelegationFixture:
    """Owner citizen, a second citizen, the demo agent and a second agent."""

    def __init__(self) -> None:
        self.auth = AuthFixture()
        self.owner = Citizen(self.auth.wallet_account, self.auth.user_id)
        self.other = Citizen(uuid4(), uuid4())
        self.auth.repository.users[self.other.wallet_account] = Identity(
            self.other.user_id, True
        )
        self.agent_id = self.auth.agent_id
        self.agent_token = self.auth.tokens["agent"]
        second_ref, self.other_agent_id = uuid4(), uuid4()
        self.other_agent_token = "sga_" + secrets.token_urlsafe(32)
        self.auth.repository.agents[second_ref] = Identity(self.other_agent_id, True)
        self.auth.config = replace(
            self.auth.config,
            agents=(
                *self.auth.config.agents,
                AgentRecord(
                    principal_ref=second_ref,
                    credential_sha256=digest(self.other_agent_token),
                ),
            ),
        )
        self.repository = MemoryDelegationRepository()
        self.repository.users |= {self.owner.user_id, self.other.user_id}
        registry = load_registry(ROOT / "registry/services")
        self.engine = PolicyEngine(
            registry.public_list(), load_policies(ROOT / "policies", registry)
        )

    @property
    def now(self) -> datetime:
        return self.auth.now

    def advance(self, delta) -> None:
        self.auth.now += delta

    def app(self):
        return create_app(
            auth_repository=self.auth.repository,
            auth_config=self.auth.config,
            auth_clock=self.auth.clock,
            delegation_repository=self.repository,
            idempotency_store=IdempotencyStore(),
        )

    def agent_headers(
        self, *, other: bool = False, key: UUID | None = None, keyed: bool = True
    ) -> dict:
        token = self.other_agent_token if other else self.agent_token
        headers = {"Authorization": "Bearer " + token}
        if keyed:
            headers["Idempotency-Key"] = str(key or uuid4())
        return headers

    def login(self, client, citizen: Citizen) -> dict:
        response = client.post(
            "/api/v1/citizen-sessions",
            json={
                "assertion": self.auth.assertion(
                    sub=str(citizen.wallet_account), auth_time=int(self.now.timestamp())
                )
            },
        )
        assert response.status_code == 201
        return {"X-CSRF-Token": response.json()["csrf_token"]}
