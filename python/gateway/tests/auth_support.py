"""Test-only persistence adapter; real production auth and crypto always execute."""

import json
import secrets
from dataclasses import replace
from datetime import UTC, datetime
from threading import Lock
from uuid import UUID, uuid4

import jwt
from cryptography.hazmat.primitives.asymmetric import ec

from svagrant_gateway.auth.config import AgentRecord, AuthConfig
from svagrant_gateway.auth.principals import digest
from svagrant_gateway.auth.repository import Identity, SessionRecord


def keypair() -> tuple[ec.EllipticCurvePrivateKey, dict]:
    key = ec.generate_private_key(ec.SECP256R1())
    public = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(key.public_key()))
    return key, public


class MemoryAuthRepository:
    def __init__(self) -> None:
        self.users: dict[UUID, Identity] = {}
        self.agents: dict[UUID, Identity] = {}
        self.sessions: dict[str, SessionRecord] = {}
        self.assertions: dict[str, datetime] = {}
        self.lock = Lock()
        self.closed = False

    def user_by_wallet(self, account_ref: UUID) -> Identity | None:
        return self.users.get(account_ref)

    def user(self, ref: UUID) -> Identity | None:
        return next((item for item in self.users.values() if item.ref == ref), None)

    def ensure_guest(
        self, account_ref: UUID, guest_expires_at: datetime
    ) -> tuple[Identity, bool]:
        with self.lock:
            made = account_ref not in self.users
            if made:
                self.users[account_ref] = Identity(
                    uuid4(), True, guest_expires_at, uuid4()
                )
            return self.users[account_ref], made

    def agent_by_principal(self, principal_ref: UUID) -> Identity | None:
        return self.agents.get(principal_ref)

    def issue_session(
        self, session: SessionRecord, jti_sha256: str, assertion_expires_at: datetime
    ) -> bool:
        with self.lock:
            if jti_sha256 in self.assertions:
                return False
            self.assertions[jti_sha256] = assertion_expires_at
            self.sessions[session.token_sha256] = session
            return True

    def find_session(self, token_sha256: str) -> SessionRecord | None:
        session = self.sessions.get(token_sha256)
        if session is None:
            return None
        user = self.user(session.user_id)
        return replace(
            session,
            user_active=user is not None and user.is_active,
            guest_expires_at=user.guest_expires_at if user else None,
        )

    def revoke_session(self, token_sha256: str, now: datetime) -> None:
        self.sessions[token_sha256] = replace(
            self.sessions[token_sha256], revoked_at=now
        )

    def close(self) -> None:
        self.closed = True


class AuthFixture:
    def __init__(self) -> None:
        self.key, self.public = keypair()
        self.wallet_account = uuid4()
        self.user_id = uuid4()
        self.agent_ref = uuid4()
        self.agent_id = uuid4()
        self.tokens = {
            kind: prefix + secrets.token_urlsafe(32)
            for kind, prefix in {
                "agent": "sga_",
                "wallet": "sgw_",
                "hospital": "sgs_",
                "attendant": "sgs_",
            }.items()
        }
        self.repository = MemoryAuthRepository()
        self.repository.users[self.wallet_account] = Identity(self.user_id, True)
        self.repository.agents[self.agent_ref] = Identity(self.agent_id, True)
        self.config = AuthConfig(
            self.public,
            digest(self.tokens["wallet"]),
            (
                AgentRecord(
                    principal_ref=self.agent_ref,
                    credential_sha256=digest(self.tokens["agent"]),
                ),
            ),
            {
                "demo-hospital": digest(self.tokens["hospital"]),
                "demo-attendant": digest(self.tokens["attendant"]),
            },
        )
        self.now = datetime.now(UTC)

    def clock(self) -> datetime:
        return self.now

    def assertion(self, **changes: object) -> str:
        issued = int(self.now.timestamp())
        claims = {
            "iss": "wallet-auth",
            "aud": "svagrant-gateway",
            "sub": str(self.wallet_account),
            "jti": str(uuid4()),
            "iat": issued,
            "exp": issued + 60,
            **changes,
        }
        return jwt.encode(claims, self.key, algorithm="ES256")
