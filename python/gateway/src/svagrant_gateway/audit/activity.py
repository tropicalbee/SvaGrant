"""Activity projection derives categories from policy-built consent claim names.

The citizen history is a read window, not retention: nothing is deleted or archived,
so the audit hash chain stays intact (ADR-030). Six calendar months have no fixed
length, so the window is stated as 183 days.
"""

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID

from pydantic import BaseModel, ConfigDict

from .events import EventType

HISTORY_WINDOW = timedelta(days=183)
MAX_PAGE = 50
_STAMP = "%Y-%m-%dT%H:%M:%S.%fZ"

CATEGORY_EVENTS = frozenset(
    {
        EventType.CONSENT_REQUESTED,
        EventType.CONSENT_APPROVED,
        EventType.CONSENT_REJECTED,
        EventType.VERIFICATION_SUCCEEDED,
        EventType.VERIFICATION_FAILED,
    }
)
RESULTS = {
    EventType.WORKFLOW_CREATED: "CREATED",
    EventType.WORKFLOW_CANCELLED: "CANCELLED",
    EventType.VISIT_CANCELLED: "CANCELLED",
    EventType.DELEGATION_REQUESTED: "REQUESTED",
    EventType.DELEGATION_APPROVED: "APPROVED",
    EventType.DELEGATION_REJECTED: "REJECTED",
    EventType.CONSENT_REQUESTED: "REQUESTED",
    EventType.CONSENT_APPROVED: "APPROVED",
    EventType.CONSENT_REJECTED: "REJECTED",
    EventType.POLICY_DENIAL: "DENIED",
    EventType.VERIFICATION_SUCCEEDED: "SUCCEEDED",
    EventType.VERIFICATION_FAILED: "FAILED",
    EventType.OPERATION_AUTHORIZED: "AUTHORIZED",
    EventType.OPERATION_INTENT_CHANGED: "INTENT_CHANGED",
    EventType.OPERATION_DECLINED: "DECLINED",
    EventType.OPERATION_EXECUTED: "EXECUTED",
    EventType.GRANT_REVOKED: "REVOKED",
    EventType.GRANT_CONSUMED: "CONSUMED",
    EventType.INVITATION_CREATED: "CREATED",
    EventType.INVITATION_ACCEPTED: "ACCEPTED",
    EventType.INVITATION_APPROVED: "APPROVED",
    EventType.INVITATION_REJECTED: "REJECTED",
    EventType.VERIFICATION_METHOD_CHOSEN: "CHOSEN",
    EventType.VERIFICATION_CHALLENGE_REISSUED: "REISSUED",
    EventType.DESK_WAIT_EXTENDED: "EXTENDED",
    EventType.DESK_WAIT_ENDED: "ENDED",
    # Never "SUCCEEDED": an assisted result is a different assurance level.
    EventType.ASSISTED_VERIFICATION_COMPLETED: "ASSISTED_UNVERIFIED",
}


def utc(value: datetime) -> datetime:
    """SQLite returns naive datetimes that were stored as UTC."""
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def cursor_payload(when: datetime, row_id: UUID) -> bytes:
    """The position of a page's last item; parse_cursor reads it back."""
    return f"{utc(when).strftime(_STAMP)}|{row_id}".encode()


class ActivityItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    event_type: EventType
    occurred_at: datetime
    workflow_id: UUID | None
    service_id: str | None
    claim_categories: list[str]
    result: str
    # True only for the owner of a demonstration workflow.
    demonstration: bool = False


@dataclass(frozen=True)
class Activity:
    id: UUID
    event_type: EventType
    occurred_at: datetime
    workflow_id: UUID | None
    service_id: str | None
    claim_categories: tuple[str, ...]
    demonstration: bool = False

    def key(self) -> str:
        timestamp = (
            self.occurred_at
            if self.occurred_at.tzinfo
            else self.occurred_at.replace(tzinfo=UTC)
        ).timestamp()
        return f"{10**20 - int(timestamp * 1_000_000):021d}:{self.id}"

    def cursor_payload(self) -> bytes:
        """The last item's time and id; no event type, workflow or claim name."""
        return cursor_payload(self.occurred_at, self.id)

    def public(self) -> ActivityItem:
        return ActivityItem(
            event_type=self.event_type,
            occurred_at=self.occurred_at,
            workflow_id=self.workflow_id,
            service_id=self.service_id,
            claim_categories=list(self.claim_categories),
            result=RESULTS[self.event_type],
            demonstration=self.demonstration,
        )


def parse_cursor(raw: bytes) -> tuple[datetime, UUID]:
    """Read a cursor payload; a bad timestamp or UUID is a ValueError."""
    stamp, row_id = raw.decode("utf-8").split("|")
    when = datetime.strptime(stamp, _STAMP).replace(tzinfo=UTC)
    parsed = UUID(row_id)
    if str(parsed) != row_id:
        raise ValueError("Invalid cursor id")
    return when, parsed
