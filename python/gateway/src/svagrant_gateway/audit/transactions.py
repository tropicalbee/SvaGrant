"""Normal writes share the business transaction; denials survive its rollback."""

from collections.abc import Iterator
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
from typing import Protocol
from uuid import UUID

from svagrant_gateway.registry.errors import ApiError

from .activity import Activity
from .events import EventType, References


class AuditTransaction(Protocol):
    def audit(self, event_type: EventType, refs: References) -> None: ...
    def activity(self, subject_ref: UUID) -> list[Activity]: ...


class AuditRepository(Protocol):
    def transaction(self) -> AbstractContextManager[AuditTransaction]: ...


@dataclass
class Denial:
    references: References | None = None


@contextmanager
def denials(repository: AuditRepository) -> Iterator[Denial]:
    scope = Denial()
    try:
        yield scope
    except ApiError as error:
        if error.code == "POLICY_DENIED" and scope.references is not None:
            try:
                with repository.transaction() as tx:
                    tx.audit(EventType.POLICY_DENIAL, scope.references)
            except Exception:
                # A failed audit cannot authorize or change the original denial.
                pass
        raise
