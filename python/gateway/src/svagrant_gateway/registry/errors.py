"""Shared fixed-code API errors; input and exception text never reach responses."""

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

ERRORS = {
    "REAUTH_REQUIRED": (403, "Reauthentication required"),
    "VALIDATION_ERROR": (422, "Invalid request"),
    "UNAUTHENTICATED": (401, "Authentication required"),
    "FORBIDDEN": (403, "Access denied"),
    "NOT_FOUND": (404, "Not found"),
    "METHOD_NOT_ALLOWED": (405, "Method not allowed"),
    "PAYLOAD_TOO_LARGE": (413, "Request too large"),
    "CONFLICT": (409, "Request conflict"),
    "INTERNAL_ERROR": (500, "Internal error"),
    "CONSENT_REQUIRED": (403, "Consent required"),
    "CONSENT_REJECTED": (403, "Consent rejected"),
    "CONSENT_EXPIRED": (403, "Consent expired"),
    "GRANT_REQUIRED": (403, "Grant required"),
    "GRANT_REVOKED": (403, "Grant revoked"),
    "GRANT_CONSUMED": (409, "Grant consumed"),
    "POLICY_DENIED": (403, "Policy denied"),
    "POLICY_CHANGED": (409, "Policy changed"),
    "CLAIM_NOT_ALLOWED": (403, "Claim not allowed"),
    "SUBJECT_MISMATCH": (403, "Subject mismatch"),
    "VERIFIER_MISMATCH": (403, "Verifier mismatch"),
    "INVALID_SIGNATURE": (403, "Invalid signature"),
    "UNTRUSTED_ISSUER": (403, "Untrusted issuer"),
    "NONCE_REPLAY": (409, "Challenge rejected"),
    "CREDENTIAL_EXPIRED": (403, "Credential expired"),
    "PRIVATE_REFERENCE_INVALID": (403, "Reference rejected"),
    "SLOT_UNAVAILABLE": (409, "Slot unavailable"),
    "EXECUTION_UNKNOWN": (409, "Execution state unknown"),
    "RATE_LIMITED": (429, "Too many requests"),
}


class ApiError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code if code in ERRORS else "INTERNAL_ERROR"
        super().__init__(self.code)


async def error_handler(_request: Request, error: Exception) -> JSONResponse:
    headers = {}
    if isinstance(error, ApiError):
        code = error.code
    elif isinstance(error, RequestValidationError):
        code = "VALIDATION_ERROR"
    elif isinstance(error, HTTPException):
        code = {
            401: "UNAUTHENTICATED",
            403: "FORBIDDEN",
            404: "NOT_FOUND",
            405: "METHOD_NOT_ALLOWED",
            409: "CONFLICT",
            413: "PAYLOAD_TOO_LARGE",
            422: "VALIDATION_ERROR",
        }.get(error.status_code, "INTERNAL_ERROR")
        if error.status_code == 405 and error.headers:
            allow = next(
                (
                    value
                    for key, value in error.headers.items()
                    if key.lower() == "allow"
                ),
                "",
            )
            methods = {
                "GET",
                "HEAD",
                "POST",
                "PUT",
                "PATCH",
                "DELETE",
                "OPTIONS",
                "TRACE",
                "CONNECT",
            }
            if allow and all(part.strip() in methods for part in allow.split(",")):
                headers["Allow"] = allow
    else:
        code = "INTERNAL_ERROR"
    status, message = ERRORS[code]
    return JSONResponse(
        status_code=status,
        headers=headers,
        content={"error": {"code": code, "message": message}},
    )


def install_error_handler(app: FastAPI) -> None:
    for kind in (ApiError, RequestValidationError, HTTPException, Exception):
        app.add_exception_handler(kind, error_handler)


# What a recorded call shows as its rule. Per route: a short name, the sections of the
# operation's policy it rests on, and one sentence.
ROUTE_RULES: dict[str, tuple[str, tuple[str, ...], str]] = {
    "POST /api/v1/workflows": (
        "create_workflow",
        ("service_id", "operation"),
        "The service and operation must have a reviewed policy.",
    ),
    "GET /api/v1/workflows/{workflow_id}": (
        "get_workflow",
        (),
        "An agent reads only its own workflow: references and states.",
    ),
    "POST /api/v1/delegations/request": (
        "request_delegation",
        ("purpose", "delegation"),
        "The backend sets the limit and expiry. A request is not an approval.",
    ),
    "POST /api/v1/citizen/delegations/{grant_id}/approve": (
        "approve_delegation",
        ("delegation",),
        "Only the grant's subject approves, after a fresh sign-in.",
    ),
    "POST /api/v1/consents/request": (
        "request_consent",
        ("credential_requirements", "consent"),
        "The claim list comes from the policy, never from the caller.",
    ),
    "POST /api/v1/wallet/consents/{request_id}/decision": (
        "decide_consent",
        ("credential_requirements",),
        "The approved claims must equal the stored set, from the subject's wallet.",
    ),
    "POST /api/v1/citizen/consents/{request_id}/method": (
        "choose_method",
        ("alternatives",),
        "Only the subject picks a method, and only one the policy lists.",
    ),
    "POST /api/v1/verifications/receipt": (
        "verification_receipt",
        ("verification",),
        "Signature, service, workflow, challenge, subject and reuse are checked.",
    ),
    "POST /api/v1/citizen/operations/{operation_ref}/approve": (
        "approve_operation",
        ("delegation",),
        "A fresh sign-in by the subject creates a single-use grant.",
    ),
    "POST /api/v1/operations/execute": (
        "execute_operation",
        ("delegation",),
        "Delegation, consent, receipt, policy and approval are checked together.",
    ),
    "POST /api/v1/workflows/{workflow_id}/invitations": (
        "create_invitation",
        ("delegation",),
        "An agent proposes; only the owner gets the link.",
    ),
}
ERROR_RULES: dict[str, str] = {
    "GRANT_REQUIRED": "Nothing happens without an active grant for exactly this step.",
    "GRANT_CONSUMED": "The policy allows one execution, and it has been used.",
    "CONSENT_REQUIRED": "A verified receipt under a live consent is needed first.",
    "CONSENT_EXPIRED": "A consent that ran out approves nothing.",
    "CLAIM_NOT_ALLOWED": "Only the claims the policy names may be shared.",
    "POLICY_DENIED": "The active policy does not allow this.",
    "POLICY_CHANGED": "The policy changed, so the earlier approval no longer counts.",
    "SUBJECT_MISMATCH": "An approval binds to one person.",
    "NOT_FOUND": "Another caller's object looks the same as an unknown one.",
    "VALIDATION_ERROR": "Unknown fields and bad values are refused.",
    "REAUTH_REQUIRED": "This step needs a sign-in from the last five minutes.",
    "CONFLICT": "The request does not fit the current state, so nothing changed.",
}
