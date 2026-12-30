"""Atomic hash-only PostgreSQL sessions and assertion replay claims."""

from dataclasses import dataclass
from datetime import datetime
from typing import Protocol
from uuid import UUID, uuid4

from sqlalchemy import Engine, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from svagrant_gateway.db.models import Agent, CitizenSession, UsedCitizenAssertion, User


@dataclass(frozen=True)
class Identity:
    ref: UUID
    is_active: bool
    guest_expires_at: datetime | None = None
    calendar_ref: UUID | None = None

    def ended(self, now: datetime) -> bool:
        return self.guest_expires_at is not None and self.guest_expires_at <= now


@dataclass(frozen=True)
class SessionRecord:
    id: UUID
    user_id: UUID
    token_sha256: str
    csrf_sha256: str
    issued_at: datetime
    expires_at: datetime
    revoked_at: datetime | None
    user_active: bool
    reauthenticated_at: datetime | None = None
    guest_expires_at: datetime | None = None


def _identity(user: User) -> Identity:
    return Identity(user.id, user.is_active, user.guest_expires_at, user.calendar_ref)


class AuthRepository(Protocol):
    def user_by_wallet(self, account_ref: UUID) -> Identity | None: ...
    def user(self, ref: UUID) -> Identity | None: ...
    def ensure_guest(
        self, account_ref: UUID, guest_expires_at: datetime
    ) -> tuple[Identity, bool]:
        """The account's user, made as a guest if there is none; True if made."""
        ...

    def agent_by_principal(self, principal_ref: UUID) -> Identity | None: ...
    def issue_session(
        self, session: SessionRecord, jti_sha256: str, assertion_expires_at: datetime
    ) -> bool: ...
    def find_session(self, token_sha256: str) -> SessionRecord | None: ...
    def revoke_session(self, token_sha256: str, now: datetime) -> None: ...
    def close(self) -> None: ...


class SqlAuthRepository:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine

    def user_by_wallet(self, account_ref: UUID) -> Identity | None:
        with Session(self.engine) as db:
            user = db.scalar(select(User).where(User.wallet_account_ref == account_ref))
            return _identity(user) if user else None

    def user(self, ref: UUID) -> Identity | None:
        with Session(self.engine) as db:
            user = db.get(User, ref)
            return _identity(user) if user else None

    def ensure_guest(
        self, account_ref: UUID, guest_expires_at: datetime
    ) -> tuple[Identity, bool]:
        with Session(self.engine) as db, db.begin():
            made = db.scalar(
                insert(User)
                .values(
                    id=uuid4(),
                    wallet_account_ref=account_ref,
                    is_active=True,
                    guest_expires_at=guest_expires_at,
                    calendar_ref=uuid4(),
                )
                .on_conflict_do_nothing(index_elements=["wallet_account_ref"])
                .returning(User.id)
            )
            user = db.scalar(select(User).where(User.wallet_account_ref == account_ref))
            assert user is not None
            return _identity(user), made is not None

    def agent_by_principal(self, principal_ref: UUID) -> Identity | None:
        with Session(self.engine) as db:
            agent = db.scalar(select(Agent).where(Agent.principal_ref == principal_ref))
            return Identity(agent.id, agent.is_active) if agent else None

    def issue_session(
        self, session: SessionRecord, jti_sha256: str, assertion_expires_at: datetime
    ) -> bool:
        with Session(self.engine) as db, db.begin():
            user = db.scalar(
                select(User).where(User.id == session.user_id).with_for_update()
            )
            if user is None or not user.is_active:
                return False
            claimed = db.scalar(
                insert(UsedCitizenAssertion)
                .values(
                    id=uuid4(), jti_sha256=jti_sha256, expires_at=assertion_expires_at
                )
                .on_conflict_do_nothing(index_elements=["jti_sha256"])
                .returning(UsedCitizenAssertion.id)
            )
            if claimed is None:
                return False
            db.add(
                CitizenSession(
                    id=session.id,
                    user_id=session.user_id,
                    token_sha256=session.token_sha256,
                    csrf_sha256=session.csrf_sha256,
                    issued_at=session.issued_at,
                    expires_at=session.expires_at,
                    revoked_at=None,
                    reauthenticated_at=session.reauthenticated_at,
                )
            )
        return True

    def find_session(self, token_sha256: str) -> SessionRecord | None:
        with Session(self.engine) as db:
            row = db.execute(
                select(CitizenSession, User.is_active, User.guest_expires_at)
                .join(User, CitizenSession.user_id == User.id)
                .where(CitizenSession.token_sha256 == token_sha256)
            ).one_or_none()
            if row is None:
                return None
            value, active, guest_expires_at = row
            return SessionRecord(
                value.id,
                value.user_id,
                value.token_sha256,
                value.csrf_sha256,
                value.issued_at,
                value.expires_at,
                value.revoked_at,
                active,
                value.reauthenticated_at,
                guest_expires_at,
            )

    def revoke_session(self, token_sha256: str, now: datetime) -> None:
        with Session(self.engine) as db, db.begin():
            db.execute(
                update(CitizenSession)
                .where(
                    CitizenSession.token_sha256 == token_sha256,
                    CitizenSession.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )

    def close(self) -> None:
        self.engine.dispose()
