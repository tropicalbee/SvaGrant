"""Fail-closed file-backed gateway ES256 signer."""

import json
from datetime import datetime
from pathlib import Path
from uuid import UUID, uuid4

import jwt

from .records import ExecutionRecord, Intent, ReceiptRecord


class SigningConfigurationError(ValueError):
    def __init__(self) -> None:
        super().__init__("Invalid gateway signing configuration")


class Signer:
    def __init__(self, path: Path) -> None:
        try:
            jwk = json.loads(path.read_text(encoding="utf-8"))
            if (
                jwk.get("kty") != "EC"
                or jwk.get("crv") != "P-256"
                or not jwk.get("d")
                or jwk.get("alg", "ES256") != "ES256"
            ):
                raise ValueError
            kid = jwk.get("kid", "gateway")
            if not isinstance(kid, str) or not kid or len(kid) > 255:
                raise ValueError
            self._key = jwt.PyJWK.from_dict(jwk).key
            self.public = json.loads(
                jwt.algorithms.ECAlgorithm.to_jwk(self._key.public_key())
            )
            self.public.update(alg="ES256", use="sig", kid=kid)
        except (OSError, ValueError, TypeError, AttributeError, jwt.PyJWTError):
            raise SigningConfigurationError from None

    def run_ticket(
        self,
        subject_ref: UUID,
        purpose: str,
        workflow_id: UUID | None,
        now: datetime,
    ) -> tuple[str, int]:
        """For the agent runner only. Its audience and claims are not those of an
        operation authorization, so neither is accepted as the other."""
        issued = int(now.timestamp())
        claims = {
            "iss": "svagrant-gateway",
            "aud": "agent-runner",
            "sub": str(subject_ref),
            "jti": str(uuid4()),
            "purpose": purpose,
            "iat": issued,
            "exp": issued + 60,
        }
        if workflow_id is not None:
            claims["workflow_id"] = str(workflow_id)
        return self._encode(claims, typ="run-ticket+jwt"), claims["exp"]

    def _encode(self, claims: dict, typ: str = "JWT") -> str:
        return jwt.encode(
            claims,
            self._key,
            algorithm="ES256",
            headers={"kid": self.public.get("kid", "gateway"), "typ": typ},
        )

    def sign(
        self,
        execution: ExecutionRecord,
        record: ReceiptRecord,
        intent: Intent,
        now: datetime,
    ) -> str:
        r = record.receipt
        issued = int(now.timestamp())
        return self._encode(
            {
                "iss": "svagrant-gateway",
                "aud": r.iss,
                "jti": str(execution.id),
                "iat": issued,
                "exp": issued + 60,
                "idempotency_key": str(execution.idempotency_key),
                "workflow_id": str(r.workflow_id),
                "operation": r.operation,
                "receipt_ref": str(r.jti),
                "service_subject_ref": str(r.service_subject_ref),
                "intent_ref": str(intent.ref) if intent.ref else None,
                "intent_version": intent.version,
            }
        )
