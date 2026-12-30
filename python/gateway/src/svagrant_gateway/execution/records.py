"""Bounded persisted execution and receipt metadata."""

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from svagrant_gateway.receipts import VerifiedReceipt


@dataclass(frozen=True)
class ReceiptRecord:
    id: UUID
    receipt: VerifiedReceipt
    subject_ref: UUID
    token_sha256: str


@dataclass(frozen=True)
class ExecutionRecord:
    id: UUID
    operation_ref: UUID
    grant_id: UUID
    receipt_id: UUID
    idempotency_key: UUID
    state: str
    updated_at: datetime
    service_result_ref: UUID | None = None
    # For the pass holder's own bookings only.
    pass_code: str | None = None
    # Set on the owner's booking when they cancel the visit.
    cancelled_at: datetime | None = None


@dataclass(frozen=True)
class BookingRecord:
    """What a citizen may see of an execution: no key, grant, receipt or subject."""

    execution_id: UUID
    workflow_id: UUID
    service_id: str
    operation: str
    state: str
    service_result_ref: UUID | None
    created_at: datetime
    updated_at: datetime
    pass_code: str | None = None
    # The visit's cancel time, also on the pass booked for it.
    cancelled_at: datetime | None = None


@dataclass(frozen=True)
class Intent:
    ref: UUID | None = None
    version: int | None = None
