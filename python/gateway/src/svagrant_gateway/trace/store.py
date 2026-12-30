"""Recorded calls: one row per call and one short row per allow-listed value."""

from dataclasses import dataclass
from datetime import datetime
from typing import Protocol
from uuid import UUID, uuid4

from sqlalchemy import ColumnElement, Engine, delete, func, select
from sqlalchemy.orm import Session

from svagrant_gateway.db.models import CallRecordField, CallRecordRow, Workflow

from .fields import flatten, unflatten

MAX_CALLS = 200


@dataclass(frozen=True)
class CallRecord:
    workflow_id: UUID
    at: datetime
    source: str
    name: str
    route: str
    status: int
    code: str | None
    sent: dict
    received: dict
    rule: str | None
    policy_lines: tuple[tuple[int, int], ...]
    id: UUID | None = None
    # Whose part the call is about; None for the workflow as a whole.
    subject_ref: UUID | None = None

    def same_as(self, other: "CallRecord") -> bool:
        """The same question with the same answer, as a polling caller sends."""
        return (
            self.subject_ref,
            self.source,
            self.route,
            self.status,
            self.code,
            self.sent,
            self.received,
        ) == (
            other.subject_ref,
            other.source,
            other.route,
            other.status,
            other.code,
            other.sent,
            other.received,
        )


class CallRepository(Protocol):
    def add(self, record: CallRecord) -> None:
        """Keep the newest MAX_CALLS of a workflow; a repeated read adds nothing."""
        ...

    def calls(self, workflow_id: UUID) -> list[CallRecord]: ...
    def truncated(self, workflow_id: UUID) -> bool:
        """Whether older calls have been dropped."""
        ...


def lines_text(lines: tuple[tuple[int, int], ...]) -> str:
    return ",".join(f"{start}-{end}" for start, end in lines)


def lines_from(text: str) -> tuple[tuple[int, int], ...]:
    return tuple(
        (int(start), int(end))
        for start, _, end in (part.partition("-") for part in text.split(",") if part)
    )


class SqlCallRepository:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine

    def add(self, record: CallRecord) -> None:
        with Session(self.engine) as db, db.begin():
            # Checked before the lock: a polling caller must not queue writers.
            if record.route.startswith("GET ") and any(
                record.same_as(item)
                for item in self._calls(
                    db,
                    record.workflow_id,
                    CallRecordRow.route == record.route,
                    CallRecordRow.source == record.source,
                )
            ):
                return
            # The workflow lock keeps the cap exact under concurrent calls.
            db.scalar(
                select(Workflow.id)
                .where(Workflow.id == record.workflow_id)
                .with_for_update()
            )
            # One row beyond the cap is kept: it is how a dropped call is known.
            old = db.scalars(
                select(CallRecordRow.id)
                .where(CallRecordRow.workflow_id == record.workflow_id)
                .order_by(CallRecordRow.at.desc(), CallRecordRow.id.desc())
                .offset(MAX_CALLS)
            ).all()
            if old:
                db.execute(
                    delete(CallRecordField).where(CallRecordField.call_id.in_(old))
                )
                db.execute(delete(CallRecordRow).where(CallRecordRow.id.in_(old)))
            call_id = uuid4()
            db.add(
                CallRecordRow(
                    id=call_id,
                    workflow_id=record.workflow_id,
                    at=record.at,
                    source=record.source,
                    name=record.name,
                    route=record.route,
                    status=record.status,
                    code=record.code,
                    rule=record.rule,
                    policy_lines=lines_text(record.policy_lines),
                    subject_ref=record.subject_ref,
                )
            )
            db.flush()
            position = 0
            for side, value in (("sent", record.sent), ("received", record.received)):
                for path, text in flatten(value):
                    db.add(
                        CallRecordField(
                            call_id=call_id,
                            position=position,
                            side=side,
                            path=path[:128],
                            value=text,
                        )
                    )
                    position += 1

    def calls(self, workflow_id: UUID) -> list[CallRecord]:
        with Session(self.engine) as db:
            return self._calls(db, workflow_id)[-MAX_CALLS:]

    def truncated(self, workflow_id: UUID) -> bool:
        with Session(self.engine) as db:
            count = db.scalar(
                select(func.count())
                .select_from(CallRecordRow)
                .where(CallRecordRow.workflow_id == workflow_id)
            )
        return count > MAX_CALLS

    def _calls(
        self, db: Session, workflow_id: UUID, *only: ColumnElement[bool]
    ) -> list[CallRecord]:
        rows = db.scalars(
            select(CallRecordRow)
            .where(CallRecordRow.workflow_id == workflow_id, *only)
            .order_by(CallRecordRow.at, CallRecordRow.id)
        ).all()
        fields: dict[tuple[UUID, str], list[tuple[str, str | None]]] = {}
        for field in db.scalars(
            select(CallRecordField)
            .where(CallRecordField.call_id.in_([row.id for row in rows]))
            .order_by(CallRecordField.position)
        ):
            fields.setdefault((field.call_id, field.side), []).append(
                (field.path, field.value)
            )
        return [
            CallRecord(
                row.workflow_id,
                row.at,
                row.source,
                row.name,
                row.route,
                row.status,
                row.code,
                unflatten(fields.get((row.id, "sent"), [])),
                unflatten(fields.get((row.id, "received"), [])),
                row.rule,
                lines_from(row.policy_lines),
                row.id,
                row.subject_ref,
            )
            for row in rows
        ]
