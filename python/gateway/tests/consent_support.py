"""Test-only consent repository and verifier; production rules and routes always run."""

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
from datetime import datetime, timedelta
from uuid import UUID

from delegation_support import (
    DelegationFixture,
    MemoryDelegationRepository,
    MemoryTransaction,
)

from svagrant_gateway.consent import Challenge, ChallengeRequest, VerifierError
from svagrant_gateway.consent.records import (
    ConsentEventRecord,
    ConsentRecord,
    VerificationRecord,
)
from svagrant_gateway.delegation.idempotency import IdempotencyStore
from svagrant_gateway.delegation.records import GrantRecord, OperationRecord
from svagrant_gateway.main import create_app
from svagrant_gateway.registry.models import ServiceRecord


class MemoryConsentTransaction(MemoryTransaction):
    store: "MemoryConsentRepository"

    def grant(self, grant_id: UUID, *, lock: bool = False) -> GrantRecord | None:
        if lock:
            self.store.locked_grants.append(grant_id)
        return super().grant(grant_id, lock=lock)

    def operation(
        self, operation_ref: UUID, *, lock: bool = False
    ) -> OperationRecord | None:
        if lock:
            self.store.locked_rows.append(("branch", operation_ref))
        return self.store.operations.get(operation_ref)

    def set_operation_state(
        self, operation_id: UUID, expected_state: str, state: str
    ) -> bool:
        current = self.store.operations.get(operation_id)
        if current is None or current.state != expected_state:
            return False
        self.store.operations[operation_id] = replace(current, state=state)
        return True

    def consent(self, consent_id: UUID, *, lock: bool = False) -> ConsentRecord | None:
        if lock:
            self.store.locked_rows.append(("consent", consent_id))
        return self.store.consents.get(consent_id)

    def consents_for_operation(self, operation_ref: UUID) -> list[ConsentRecord]:
        return [
            item
            for item in self.store.consents.values()
            if item.operation_ref == operation_ref
        ]

    def pending_for_subject(
        self, subject_ref: UUID, now: datetime
    ) -> list[ConsentRecord]:
        return [
            item
            for item in self.store.consents.values()
            if item.subject_ref == subject_ref
            and item.state in {"PENDING", "APPROVED"}
            and item.expires_at > now
        ]

    def add_consent(
        self, consent: ConsentRecord, verification: VerificationRecord
    ) -> None:
        self.store.consents[consent.id] = consent
        self.store.verifications[verification.id] = verification

    def set_consent_state(
        self, consent_id: UUID, expected_state: str, state: str
    ) -> bool:
        current = self.store.consents.get(consent_id)
        if current is None or current.state != expected_state:
            return False
        self.store.consents[consent_id] = replace(current, state=state)
        return True

    def set_ends(
        self,
        consent_id: UUID,
        consent_end: datetime,
        grant_id: UUID,
        grant_end: datetime,
    ) -> None:
        self.store.consents[consent_id] = replace(
            self.store.consents[consent_id], expires_at=consent_end
        )
        self.store.grants[grant_id] = replace(
            self.store.grants[grant_id], expires_at=grant_end
        )

    def set_desk_ticket(self, consent_id: UUID, ticket: str) -> None:
        self.store.consents[consent_id] = replace(
            self.store.consents[consent_id], desk_ticket=ticket
        )

    def verification_for(self, consent_id: UUID) -> VerificationRecord | None:
        return next(
            (
                item
                for item in self.store.verifications.values()
                if item.consent_request_id == consent_id
            ),
            None,
        )

    def set_verification_state(
        self, verification_id: UUID, state: str, expires_at: datetime | None = None
    ) -> None:
        current = self.store.verifications[verification_id]
        self.store.verifications[verification_id] = replace(
            current, state=state, expires_at=expires_at or current.expires_at
        )

    def set_verification_method(self, verification_id: UUID, method: str) -> None:
        self.store.verifications[verification_id] = replace(
            self.store.verifications[verification_id], verification_method=method
        )

    def event_exists(self, wallet_event_ref: UUID) -> bool:
        return any(
            item.wallet_event_ref == wallet_event_ref for item in self.store.events
        )

    def add_event(self, event: ConsentEventRecord) -> None:
        self.store.events.append(event)


class MemoryConsentRepository(MemoryDelegationRepository):
    def __init__(self) -> None:
        super().__init__()
        self.consents: dict[UUID, ConsentRecord] = {}
        self.verifications: dict[UUID, VerificationRecord] = {}
        self.events: list[ConsentEventRecord] = []
        self.locked_grants: list[UUID] = []

    @contextmanager
    def transaction(self) -> Iterator[MemoryConsentTransaction]:
        with self.lock:
            names = (
                "audit_events",
                "audit_service_ids",
                "users",
                "workflows",
                "operations",
                "grants",
                "invitations",
                "consents",
                "verifications",
                "events",
            )
            previous = {name: getattr(self, name) for name in names}
            for name, value in previous.items():
                setattr(self, name, deepcopy(value))
            try:
                yield MemoryConsentTransaction(self)
            except BaseException:
                for name, value in previous.items():
                    setattr(self, name, value)
                raise


class FakeVerifier:
    """Records every call; never sees a real network."""

    def __init__(self, fixture: "ConsentFixture") -> None:
        self.fixture = fixture
        self.calls: list[tuple[ServiceRecord, ChallengeRequest]] = []
        self.fail = False
        self.audience: str | None = None
        self.expires_at: datetime | None = None
        self.nonce = "TEST_NONCE_" + "n" * 32
        # Runs once inside the next call, as another request would.
        self.during: Callable[[], None] | None = None
        self.ticket = "7Q2F"

    def create_challenge(
        self, service: ServiceRecord, request: ChallengeRequest
    ) -> Challenge:
        self.calls.append((service, request))
        hook, self.during = self.during, None
        if hook:
            hook()
        if self.fail:
            raise VerifierError
        # As the real verifiers do: five minutes, cut at the consent's end.
        expires_at = min(self.fixture.now + timedelta(minutes=5), request.expires_at)
        return Challenge(
            nonce=self.nonce,
            audience=self.audience or service.service_id,
            expires_at=self.expires_at or expires_at,
            ticket=self.ticket
            if request.verification_method == "assisted_manual"
            else None,
        )


class ConsentFixture(DelegationFixture):
    def __init__(self) -> None:
        super().__init__()
        self.repository = MemoryConsentRepository()
        self.repository.users |= {self.owner.user_id, self.other.user_id}
        self.verifier = FakeVerifier(self)
        self.wallet_headers = {"Authorization": "Bearer " + self.auth.tokens["wallet"]}

    def app(self):
        return create_app(
            auth_repository=self.auth.repository,
            auth_config=self.auth.config,
            auth_clock=self.auth.clock,
            delegation_repository=self.repository,
            consent_repository=self.repository,
            verifier_client=self.verifier,
            idempotency_store=IdempotencyStore(),
        )
