"""Records each call that names a workflow, after the call has done its own work.

The recorder only reads the finished request and response. It runs outside the
call's transactions, and any failure in it is logged and swallowed.
"""

import json
import logging
from pathlib import Path
from uuid import UUID

import jwt
from starlette.concurrency import run_in_threadpool
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from svagrant_gateway.audit import EventType
from svagrant_gateway.auth.principals import (
    AgentPrincipal,
    CitizenPrincipal,
    Principal,
    ServicePrincipal,
    WalletServicePrincipal,
)
from svagrant_gateway.receipts import ALTERNATIVE_METHODS, METHOD_ASSURANCE
from svagrant_gateway.registry.errors import ERROR_RULES, ERRORS, ROUTE_RULES
from svagrant_gateway.workflow import ALL_STATES

from .fields import summarize
from .store import CallRecord

logger = logging.getLogger(__name__)

PREFIX = "/api/v1/"
MAX_BODY = 65536
# Ids a request may carry instead of the workflow's own.
ID_NAMES = (
    "workflow_id",
    "request_id",
    "consent_request_id",
    "grant_id",
    "operation_ref",
    "execution_id",
    "invitation_id",
)


def vocabulary(state: object) -> tuple[frozenset[str], frozenset[str]]:
    """The words the registry, policies and state machines already publish."""
    words = set(ALL_STATES) | set(ERRORS) | set(METHOD_ASSURANCE)
    words |= set(METHOD_ASSURANCE.values()) | set(ALTERNATIVE_METHODS)
    words |= {event.value for event in EventType}
    words |= {
        "ACCEPTED",
        "SYNCED",
        "PENDING_OWNER_APPROVAL",
        "WORKFLOW_DELEGATION",
        "OPERATION_AUTHORIZATION",
        "SLOT_UNAVAILABLE",
        "APPOINTMENT_NOT_LINKED",
        "read",
        "write",
    }
    claims: set[str] = set()
    for policy in state.policies.values():
        words |= {policy.service_id, policy.operation, policy.purpose, policy.version}
        words |= set(policy.alternatives)
        claims |= set(policy.credential_requirements.required_claims)
    return frozenset(words), frozenset(claims)


def section_lines(path: Path, sections: tuple[str, ...]) -> tuple[tuple[int, int], ...]:
    """1-based line ranges of top-level keys in a policy file."""
    found: list[list] = []
    lines = path.read_text(encoding="utf-8").splitlines()
    for number, line in enumerate(lines, 1):
        if line and not line[0].isspace() and ":" in line:
            found.append([line.partition(":")[0], number, number])
        elif found and line.strip():
            found[-1][2] = number
    return tuple((start, end) for key, start, end in found if key in sections)


def _object(raw: bytes) -> dict:
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError):
        return {}
    return value if isinstance(value, dict) else {}


def locate(tx: object, ids: dict) -> tuple[UUID, UUID | None] | None:
    """The workflow the ids belong to, and the person whose part they point at."""
    workflow_id, objects = None, []
    for name in ID_NAMES:
        try:
            ref = UUID(str(ids[name]))
        except (KeyError, ValueError):
            continue
        if name == "workflow_id":
            workflow_id = ref if tx.workflow(ref) else None
            continue
        if name == "execution_id":
            execution = tx.execution(ref)
            found = tx.operation(execution.operation_ref) if execution else None
        else:
            found = {
                "request_id": tx.consent,
                "consent_request_id": tx.consent,
                "grant_id": tx.grant,
                "operation_ref": tx.operation,
                "invitation_id": tx.invitation,
            }[name](ref)
        if found is not None:
            # An invitation is the owner's; everything else is one person's part.
            objects.append((found.workflow_id, getattr(found, "subject_ref", None)))
    workflow_id = workflow_id or next((item[0] for item in objects), None)
    if workflow_id is None:
        return None
    subject = next((s for w, s in objects if w == workflow_id and s), None)
    return workflow_id, subject


def branch_subject(operations: list, operation: object) -> UUID | None:
    """Whose branch a call names by its operation alone; live branches come first."""
    return next(
        (item.subject_ref for item in operations if item.operation == operation), None
    )


def source_of(tx: object, caller: Principal, workflow_id: UUID) -> str | None:
    """Who the call is from, or None when this caller has no part in the workflow."""
    workflow = tx.workflow(workflow_id)
    if workflow is None:
        return None
    if isinstance(caller, AgentPrincipal):
        return "agent" if workflow.agent_ref == caller.ref else None
    if isinstance(caller, CitizenPrincipal):
        allowed = {workflow.owner_ref} | tx.participant_refs(workflow_id)
        return "citizen" if caller.ref in allowed else None
    if isinstance(caller, ServicePrincipal):
        takes_part = any(
            item.service_id == caller.ref for item in tx.operations(workflow_id)
        )
        return caller.ref.removeprefix("demo-") if takes_part else None
    return "wallet" if isinstance(caller, WalletServicePrincipal) else None


class TraceRecorder:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        state = getattr(scope.get("app"), "state", None)
        if (
            scope["type"] != "http"
            or not scope["path"].startswith(PREFIX)
            or getattr(state, "call_repository", None) is None
        ):
            await self.app(scope, receive, send)
            return
        scope.setdefault("state", {})
        sent, received = bytearray(), bytearray()
        status = 500

        async def read() -> Message:
            message = await receive()
            if message["type"] == "http.request" and len(sent) <= MAX_BODY:
                sent.extend(message.get("body", b""))
            return message

        async def write(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            elif message["type"] == "http.response.body":
                if len(received) <= MAX_BODY:
                    received.extend(message.get("body", b""))
                # Recorded before the caller sees the answer, so a read that
                # follows it finds the call.
                if not message.get("more_body"):
                    await run_in_threadpool(
                        self.record, scope, bytes(sent), status, bytes(received)
                    )
            await send(message)

        await self.app(scope, read, write)

    def record(self, scope: Scope, sent: bytes, status: int, received: bytes) -> None:
        try:
            self._record(scope, sent, status, received)
        except Exception:
            # Fixed text: the failed call's data must not reach a log.
            logger.warning("call record was not stored")

    def _record(self, scope: Scope, sent: bytes, status: int, received: bytes) -> None:
        state = scope["app"].state
        caller = scope["state"].get("principal")
        route = scope.get("route")
        if caller is None or route is None or route.path.endswith("/trace"):
            return
        body, answer = _object(sent), _object(received)
        # An answer names the workflow only when the call was allowed.
        ids = body | scope.get("path_params", {})
        if status < 300:
            ids = {key: answer[key] for key in ID_NAMES if key in answer} | ids
        claims_in = {}
        if isinstance(body.get("receipt"), str):
            # Unverified, and used only to find the workflow of a service's own call.
            claims_in = jwt.decode(body["receipt"], options={"verify_signature": False})
            ids = ids | {"workflow_id": claims_in.get("workflow_id")}
        key = f"{scope['method']} {route.path}"
        name, sections, rule = ROUTE_RULES.get(key, (route.name, (), None))
        if "consent_request_id" in claims_in:
            ids["consent_request_id"] = claims_in["consent_request_id"]
        with state.execution_repository.transaction() as tx:
            located = locate(tx, ids)
            if located is None:
                return
            workflow_id, subject = located
            source = source_of(tx, caller, workflow_id)
            if source is None:
                return
            operations = tx.operations(workflow_id)
            owner = tx.workflow(workflow_id).owner_ref
        code = None
        if status >= 400:
            code = str(answer.get("error", {}).get("code", "INTERNAL_ERROR"))
            rule = ERROR_RULES.get(code, rule)
        words, claim_names = vocabulary(state)
        wanted = body.get("operation") or claims_in.get("operation")
        # A person's own call is about them. An invitation is the owner's act.
        if isinstance(caller, CitizenPrincipal) and caller.ref != owner:
            subject = caller.ref
        elif subject is None and "/invitations" not in route.path:
            subject = branch_subject(operations, wanted or answer.get("operation"))
        operation = next(
            (item for item in operations if item.operation == wanted), operations[0]
        )
        path = (
            state.policy_directory
            / operation.service_id
            / operation.operation
            / f"{operation.policy_version}.yaml"
        )
        state.call_repository.add(
            CallRecord(
                workflow_id=workflow_id,
                at=state.auth_clock(),
                source=source,
                name=name[:64],
                route=key[:128],
                status=status,
                code=code,
                sent=summarize(body, words, claim_names),
                received=summarize(answer, words, claim_names),
                rule=rule,
                policy_lines=section_lines(path, sections) if sections else (),
                subject_ref=subject,
            )
        )
