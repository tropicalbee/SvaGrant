"""Activity projection derives categories from policy-built consent claim names."""

from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict

from .events import EventType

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
    EventType.OPERATION_EXECUTED: "EXECUTED",
    EventType.GRANT_REVOKED: "REVOKED",
    EventType.GRANT_CONSUMED: "CONSUMED",
}


class ActivityItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    event_type: EventType
    occurred_at: datetime
    workflow_id: UUID | None
    service_id: str | None
    claim_categories: list[str]
    result: str


@dataclass(frozen=True)
class Activity:
    id: UUID
    event_type: EventType
    occurred_at: datetime
    workflow_id: UUID | None
    service_id: str | None
    claim_categories: tuple[str, ...]

    def key(self) -> str:
        timestamp = (
            self.occurred_at
            if self.occurred_at.tzinfo
            else self.occurred_at.replace(tzinfo=UTC)
        ).timestamp()
        return f"{10**20 - int(timestamp * 1_000_000):021d}:{self.id}"

    def public(self) -> ActivityItem:
        return ActivityItem(
            event_type=self.event_type,
            occurred_at=self.occurred_at,
            workflow_id=self.workflow_id,
            service_id=self.service_id,
            claim_categories=list(self.claim_categories),
            result=RESULTS[self.event_type],
        )
