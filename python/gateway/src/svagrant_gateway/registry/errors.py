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
