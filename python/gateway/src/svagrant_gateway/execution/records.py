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


@dataclass(frozen=True)
class Intent:
    ref: UUID | None = None
    version: int | None = None
