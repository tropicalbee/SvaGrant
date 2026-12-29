"""Schema-bound gateway calls and a fail-closed reference-only projection."""

import json
import re
from dataclasses import dataclass
from datetime import datetime
from threading import RLock
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .config import ConfigurationError


@dataclass(frozen=True)
class Job:
    """What one operation's policy says; a test holds this equal to the files."""

    service_id: str
    purpose: str
    claims: tuple[str, ...]


JOBS = {
    "book_appointment": Job(
        "demo-hospital", "patient_registration", ("full_name", "date_of_birth")
    ),
    "issue_attendant_pass": Job(
        "demo-attendant", "attendant_registration", ("full_name", "age_over_18")
    ),
}
OPERATION = "book_appointment"
SERVICE = JOBS[OPERATION].service_id
PURPOSE = JOBS[OPERATION].purpose
JobName = Literal["book_appointment", "issue_attendant_pass"]
# Tools that act on the branch of the operation they name.
BRANCH_TOOLS = frozenset(
    {
        "request_delegation",
        "request_consent",
        "execute_operation",
        "request_operation_approval",
        "get_private_input_link",
    }
)


def state_key(workflow: str, operation: str) -> str:
    """Where the last seen state of one operation of a workflow is kept."""
    return workflow if operation == OPERATION else f"{workflow}/{operation}"


STATES = frozenset(
    "DRAFT AWAITING_DELEGATION ACTIVE AWAITING_PRIVATE_INPUT AWAITING_CONSENT "
    "AWAITING_VERIFICATION AWAITING_OPERATION_APPROVAL READY_FOR_EXECUTION "
    "EXECUTING COMPLETED PARTIALLY_COMPLETED CANCELLED FAILED EXPIRED "
    "PROPOSED REVOKED RESERVED CONSUMED PENDING APPROVED REJECTED SUPERSEDED "
    "NOT_STARTED REQUEST_CREATED AWAITING_PRESENTATION PRESENTATION_RECEIVED "
    "VERIFIED AUTHORIZED IN_PROGRESS SUCCEEDED UNKNOWN PENDING_OWNER_APPROVAL".split()
)
CODES = frozenset(
    "VALIDATION_ERROR UNAUTHENTICATED FORBIDDEN NOT_FOUND METHOD_NOT_ALLOWED "
    "CONFLICT INTERNAL_ERROR CONSENT_REQUIRED CONSENT_REJECTED CONSENT_EXPIRED "
    "GRANT_REQUIRED GRANT_REVOKED GRANT_CONSUMED POLICY_DENIED POLICY_CHANGED "
    "CLAIM_NOT_ALLOWED SUBJECT_MISMATCH VERIFIER_MISMATCH INVALID_SIGNATURE "
    "UNTRUSTED_ISSUER NONCE_REPLAY CREDENTIAL_EXPIRED PRIVATE_REFERENCE_INVALID "
    "SLOT_UNAVAILABLE EXECUTION_UNKNOWN GATEWAY_UNAVAILABLE INVALID_RESPONSE "
    "FINAL_STATE_REQUIRED".split()
)


class Arguments(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


PublicText = Annotated[
    str,
    Field(
        min_length=1,
        max_length=255,
        pattern=r"^[A-Za-z0-9 .:/_-]+$",
        strict=True,
    ),
]
ServiceName = Annotated[str, Field(pattern=r"^[a-z][a-z0-9-]{0,63}$", strict=True)]
OperationName = Annotated[str, Field(pattern=r"^[a-z][a-z0-9_]{0,63}$", strict=True)]
Version = Annotated[str, Field(pattern=r"^\d+\.\d+\.\d+$", max_length=32, strict=True)]


class Discover(Arguments):
    """Discovery takes no authority or private parameters."""


class ServiceOperation(Arguments):
    service_id: ServiceName
    operation: OperationName


class Create(Arguments):
    service_id: Literal["demo-hospital"]
    operation: Literal["book_appointment"]


class Workflow(Arguments):
    workflow_id: UUID


class Operation(Workflow):
    operation: JobName


class Invite(Workflow):
    service_id: ServiceName
    operation: OperationName


class Consent(Arguments):
    request_id: UUID


class Execution(Arguments):
    execution_id: UUID


class Wait(Arguments):
    reason: Literal["delegation", "consent", "operation_approval", "verification"]


ARGUMENTS: dict[str, type[Arguments]] = {
    "discover_services": Discover,
    "get_service_requirements": ServiceOperation,
    "get_alternative_methods": ServiceOperation,
    "create_workflow": Create,
    "request_delegation": Operation,
    "get_workflow": Workflow,
    "request_consent": Operation,
    "get_consent": Consent,
    "execute_operation": Operation,
    "reconcile_operation": Execution,
    "wait_for_human": Wait,
    "get_pending_actions": Workflow,
}
LOOP_TOOLS = frozenset(ARGUMENTS)
ARGUMENTS.update(
    {
        "invite_participant": Invite,
        "cancel_workflow": Workflow,
        "get_private_input_link": Operation,
        "request_operation_approval": Operation,
    }
)


def tool_schemas() -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": name,
                "description": name.replace("_", " "),
                "strict": True,
                "parameters": model.model_json_schema(),
            },
        }
        for name, model in ARGUMENTS.items()
        if name in LOOP_TOOLS
    ]


def parse_arguments(name: str, arguments: Any) -> dict[str, Any]:
    try:
        model = ARGUMENTS[name]
        if not isinstance(arguments, dict):
            raise ValueError
        return model.model_validate_json(json.dumps(arguments)).model_dump(mode="json")
    except (KeyError, ValueError, TypeError, ValidationError):
        raise ValueError("Invalid tool arguments") from None


class View(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)


class BranchView(View):
    operation_ref: UUID
    service_id: str
    operation: str
    state: str
    pending_grant_id: UUID | None = None
    pending_execution_id: UUID | None = None


class WorkflowView(View):
    workflow_id: UUID
    state: str
    operations: list[BranchView]


class GrantView(View):
    grant_id: UUID
    workflow_id: UUID
    status: str


class InvitationView(View):
    invitation_id: UUID
    status: str
    expires_at: datetime


def validate_input_url(value: str) -> str:
    url = urlsplit(value)
    local = url.hostname in {"localhost", "127.0.0.1", "::1"} or bool(
        url.hostname and url.hostname.endswith((".localhost", ".test"))
    )
    if (
        not url.hostname
        or not (url.scheme == "https" or (url.scheme == "http" and local))
        or url.username
        or url.password
        or "?" in value
        or "#" in value
        or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in value)
    ):
        raise ValueError("Invalid private input URL")
    _ = url.port
    return value


class InputLinkView(View):
    workflow_id: UUID
    operation: JobName
    input_url: str


class ApprovalRequestView(View):
    workflow_id: UUID
    operation_ref: UUID
    operation: JobName
    state: Literal["AWAITING_OPERATION_APPROVAL"]


class ConsentView(View):
    request_id: UUID
    workflow_id: UUID
    status: str
    requested_claims: list[str]


class ExecutionView(View):
    execution_id: UUID
    workflow_id: UUID
    operation: str
    state: str
    updated_at: datetime


class PublicServiceView(View):
    service_id: ServiceName
    display_name: PublicText
    type: Annotated[str, Field(pattern=r"^[A-Z][A-Z0-9_]{0,31}$", strict=True)]
    status: Annotated[str, Field(pattern=r"^[A-Z][A-Z0-9_]{0,31}$", strict=True)]
    operations: list[OperationName]
    policy_version: Version
    accepted_issuers: list[PublicText]


class ServicesView(View):
    items: list[PublicServiceView]


class RequirementsView(View):
    service_id: ServiceName
    operation: OperationName
    policy_version: Version
    credential_type: PublicText
    required_claims: list[OperationName]
    accepted_issuers: list[PublicText]
    holder_binding_required: bool


class AlternativeView(View):
    method: OperationName


class AlternativesView(View):
    items: list[AlternativeView]


PUBLIC_READS = frozenset(
    {"discover_services", "get_service_requirements", "get_alternative_methods"}
)
PUBLIC_FIELDS = frozenset(
    {
        "items",
        "service_id",
        "display_name",
        "type",
        "status",
        "operations",
        "policy_version",
        "accepted_issuers",
        "operation",
        "credential_type",
        "required_claims",
        "holder_binding_required",
        "method",
    }
)
HUMAN_ACTIONS = {
    "AWAITING_DELEGATION": "approve_delegation",
    "AWAITING_CONSENT": "approve_consent",
    "AWAITING_OPERATION_APPROVAL": "approve_operation",
}


VIEWS: dict[str, type[View]] = {
    "discover_services": ServicesView,
    "get_service_requirements": RequirementsView,
    "get_alternative_methods": AlternativesView,
    "create_workflow": WorkflowView,
    "get_workflow": WorkflowView,
    "request_delegation": GrantView,
    "request_consent": ConsentView,
    "get_consent": ConsentView,
    "execute_operation": ExecutionView,
    "reconcile_operation": ExecutionView,
    "invite_participant": InvitationView,
    "cancel_workflow": WorkflowView,
    "get_private_input_link": InputLinkView,
    "request_operation_approval": ApprovalRequestView,
}


def project(
    value: dict[str, Any], *, public: bool = False, jobs: tuple[str, ...] = (OPERATION,)
) -> dict[str, Any]:
    if public:
        # Reviewed public metadata is data, never tool definitions.
        return {
            key: [project(entry, public=True, jobs=jobs) for entry in item]
            if key == "items"
            else item
            for key, item in value.items()
            if key in PUBLIC_FIELDS
        }
    result = {}
    for key, item in value.items():
        # Only the branch this caller may act on names the booking it must settle.
        if key == "pending_execution_id" and value.get("operation") not in jobs:
            continue
        if key in {
            "workflow_id",
            "grant_id",
            "request_id",
            "execution_id",
            "operation_ref",
            "invitation_id",
            "pending_grant_id",
            "pending_execution_id",
        }:
            try:
                result[key] = str(UUID(item))
            except (ValueError, TypeError, AttributeError):
                result[key] = "[redacted]"
        elif key in {"state", "status"}:
            result[key] = item if item in STATES else "[redacted]"
        elif key == "service_id":
            known = {JOBS[job].service_id for job in jobs}
            result[key] = item if item in known else "[redacted]"
        elif key == "operation":
            result[key] = item if item in jobs else "[redacted]"
        elif key == "requested_claims":
            known = {claim for job in jobs for claim in JOBS[job].claims}
            result[key] = [claim if claim in known else "[redacted]" for claim in item]
        elif key == "operations":
            result[key] = [project(branch, jobs=jobs) for branch in item]
        elif key in {"updated_at", "expires_at"}:
            result[key] = item
        elif key == "input_url":
            result[key] = validate_input_url(item)
    return result


def branch_state(data: dict, operation: str, service_id: str) -> str | None:
    """The state of the one live branch for this operation, if there is just one."""
    branches = [
        branch
        for branch in data.get("operations", [])
        if branch.get("service_id") == service_id
        and branch.get("operation") == operation
    ]
    # A declined branch may have been replaced by a new one.
    branches = [b for b in branches if b.get("state") != "CANCELLED"] or branches
    if len(branches) != 1 or branches[0].get("state") not in STATES:
        return None
    return branches[0]["state"]


@dataclass(frozen=True)
class ToolResult:
    status: int
    data: dict[str, Any]

    def model_value(self) -> dict[str, Any]:
        return {"http_status": self.status, **self.data}


def error_result(code: str, status: int = 0) -> ToolResult:
    return ToolResult(status, {"error": {"code": code}})


class Gateway:
    def __init__(
        self,
        base_url: str,
        token: str,
        subject_ref: UUID,
        *,
        transport: httpx.BaseTransport | None = None,
        jobs: tuple[str, ...] = (OPERATION,),
    ) -> None:
        try:
            url = urlsplit(base_url)
            local = url.hostname in {"localhost", "127.0.0.1", "::1"} or bool(
                url.hostname and url.hostname.endswith(".localhost")
            )
            if (
                not url.hostname
                or not (url.scheme == "https" or (url.scheme == "http" and local))
                or url.username
                or url.password
                or url.query
                or url.fragment
                or url.path not in {"", "/"}
                or not re.fullmatch(r"sga_[A-Za-z0-9_-]{43}", token)
            ):
                raise ValueError
            _ = url.port
        except ValueError:
            raise ConfigurationError() from None
        self.subject_ref = subject_ref
        # What this caller may act on and see; a run of the agent has one.
        self.jobs = jobs
        self.lock = RLock()
        self.workflow_states: dict[str, str] = {}
        self.unreconciled: set[str] = set()
        self.client = httpx.Client(
            base_url=base_url.rstrip("/"),
            headers={"Authorization": "Bearer " + token},
            timeout=10,
            transport=transport,
            follow_redirects=False,
            trust_env=False,
        )

    def close(self) -> None:
        with self.lock:
            self.client.close()

    def call(self, name: str, arguments: Any) -> ToolResult:
        with self.lock:
            return self._call(name, arguments)

    def _remember(self, name: str, data: dict[str, Any]) -> None:
        workflow = data.get("workflow_id")
        if not isinstance(workflow, str):
            return
        seen = []
        if name in {"create_workflow", "get_workflow", "cancel_workflow"}:
            for operation, job in JOBS.items():
                key = state_key(workflow, operation)
                state = branch_state(data, operation, job.service_id)
                if state is None:
                    self.workflow_states.pop(key, None)
                else:
                    self.workflow_states[key] = state
                    seen.append(state)
        elif (
            name in {"execute_operation", "reconcile_operation"}
            and data.get("state") in STATES
        ):
            operation = data.get("operation")
            if operation in JOBS:
                self.workflow_states[state_key(workflow, operation)] = data["state"]
                seen.append(data["state"])
        if any(state in {"UNKNOWN", "EXECUTING"} for state in seen):
            self.unreconciled.add(workflow)
        elif name == "reconcile_operation" and data.get("state") in {
            "SUCCEEDED",
            "FAILED",
        }:
            self.unreconciled.discard(workflow)

    def grant_status(self, grant_id: str) -> str | None:
        """The agent's own delegation request; None when it cannot be read."""
        with self.lock:
            try:
                response = self.client.get(f"/api/v1/delegations/{UUID(grant_id)}")
                if response.status_code != 200:
                    return None
                status = GrantView.model_validate_json(response.content).status
            except (httpx.RequestError, ValueError, ValidationError):
                return None
        return status if status in STATES else None

    def settled(self, execution_id: str) -> ToolResult | None:
        """The agent's own execution, once it has succeeded or failed; else None."""
        with self.lock:
            try:
                response = self.client.get(f"/api/v1/operations/{UUID(execution_id)}")
                if response.status_code != 200:
                    return None
                view = ExecutionView.model_validate_json(response.content)
            except (httpx.RequestError, ValueError, ValidationError):
                return None
            data = project(view.model_dump(mode="json"), jobs=self.jobs)
            if data["execution_id"] != execution_id or data["state"] not in {
                "SUCCEEDED",
                "FAILED",
            }:
                return None
            self._remember("reconcile_operation", data)
            return ToolResult(response.status_code, data)

    def reconcile_pending(self, arguments: Any) -> ToolResult:
        """Settle the open booking of one branch, for a caller that lost its id."""
        try:
            args = Operation.model_validate_json(json.dumps(arguments)).model_dump(
                mode="json"
            )
        except (TypeError, ValueError):
            return error_result("VALIDATION_ERROR")
        if args["operation"] not in self.jobs:
            return error_result("VALIDATION_ERROR")
        with self.lock:
            view = self._call("get_workflow", {"workflow_id": args["workflow_id"]})
            if "error" in view.data:
                return view
            pending = next(
                (
                    branch["pending_execution_id"]
                    for branch in view.data.get("operations", [])
                    if branch.get("operation") == args["operation"]
                    and "pending_execution_id" in branch
                ),
                None,
            )
            if pending is None:
                return error_result("CONFLICT")
            return self._call("reconcile_operation", {"execution_id": pending})

    def _forget(self, workflow: str) -> None:
        for operation in JOBS:
            self.workflow_states.pop(state_key(workflow, operation), None)

    def _unknown(
        self, workflow: str, status: int = 0, operation: str = OPERATION
    ) -> ToolResult:
        self.workflow_states[state_key(workflow, operation)] = "UNKNOWN"
        self.unreconciled.add(workflow)
        return error_result("EXECUTION_UNKNOWN", status)

    def _call(self, name: str, arguments: Any) -> ToolResult:
        try:
            args = parse_arguments(name, arguments)
        except ValueError:
            return error_result("VALIDATION_ERROR")
        response_refs = {
            key: args[key]
            for key in ("workflow_id", "request_id", "execution_id")
            if key in args
        }
        if name == "invite_participant":
            response_refs = {}
        if name == "wait_for_human":
            return error_result("VALIDATION_ERROR")
        operation = args.get("operation", OPERATION)
        if name in BRANCH_TOOLS and operation not in self.jobs:
            return error_result("VALIDATION_ERROR")
        if name == "execute_operation" and (
            args["workflow_id"] in self.unreconciled
            or self.workflow_states.get(state_key(args["workflow_id"], operation))
            != "READY_FOR_EXECUTION"
        ):
            return error_result("VALIDATION_ERROR")
        if name == "get_pending_actions":
            result = self._call("get_workflow", args)
            if "error" in result.data:
                return result
            return ToolResult(
                result.status,
                {
                    "workflow_id": result.data["workflow_id"],
                    "state": result.data["state"],
                    "human_action": HUMAN_ACTIONS.get(result.data["state"], "none"),
                },
            )
        path, method = "", "POST"
        params = None
        if name == "discover_services":
            path, method = "/api/v1/services", "GET"
        elif name in {"get_service_requirements", "get_alternative_methods"}:
            suffix = (
                "requirements" if name == "get_service_requirements" else "alternatives"
            )
            path, method = f"/api/v1/services/{args['service_id']}/{suffix}", "GET"
            params = {"operation": args["operation"]}
        elif name == "create_workflow":
            path = "/api/v1/workflows"
            args["subject_ref"] = str(self.subject_ref)
        elif name == "request_delegation":
            path = "/api/v1/delegations/request"
            args["purpose"] = JOBS[operation].purpose
        elif name == "request_consent":
            path = "/api/v1/consents/request"
        elif name == "execute_operation":
            path = "/api/v1/operations/execute"
        elif name == "get_workflow":
            path, method = f"/api/v1/workflows/{args['workflow_id']}", "GET"
        elif name == "invite_participant":
            path = f"/api/v1/workflows/{args.pop('workflow_id')}/invitations"
        elif name == "cancel_workflow":
            path = f"/api/v1/workflows/{args.pop('workflow_id')}/cancel"
        elif name == "get_private_input_link":
            path, method = (
                f"/api/v1/workflows/{args['workflow_id']}/private-input-link",
                "GET",
            )
            params = {"operation": args["operation"]}
        elif name == "request_operation_approval":
            path = "/api/v1/operations/request-authorization"
        elif name == "get_consent":
            path, method = f"/api/v1/consents/{args['request_id']}", "GET"
        elif name == "reconcile_operation":
            path = f"/api/v1/operations/{args['execution_id']}/reconcile"
            args = {}
        try:
            response = self.client.request(
                method,
                path,
                headers={"Idempotency-Key": str(uuid4())} if method == "POST" else {},
                json=args if method == "POST" else None,
                params=params,
            )
        except httpx.RequestError:
            if name == "execute_operation":
                return self._unknown(args["workflow_id"], operation=operation)
            if name == "get_workflow":
                self._forget(args["workflow_id"])
            return error_result("GATEWAY_UNAVAILABLE")
        if name == "execute_operation" and response.status_code >= 500:
            return self._unknown(args["workflow_id"], response.status_code, operation)
        if response.status_code >= 400:
            try:
                code = response.json()["error"]["code"]
                if not isinstance(code, str) or code not in CODES:
                    code = "INTERNAL_ERROR"
            except (ValueError, KeyError, TypeError):
                code = "INTERNAL_ERROR"
            if "workflow_id" in args and code == "EXECUTION_UNKNOWN":
                return self._unknown(
                    args["workflow_id"], response.status_code, operation
                )
            if name == "get_workflow":
                self._forget(args["workflow_id"])
            return error_result(code, response.status_code)
        if response.status_code not in {200, 201}:
            if name == "execute_operation":
                return self._unknown(
                    args["workflow_id"], response.status_code, operation
                )
            return error_result("INVALID_RESPONSE", response.status_code)
        try:
            parsed = VIEWS[name].model_validate_json(response.content)
            data = project(
                parsed.model_dump(mode="json", exclude_unset=True),
                public=name in PUBLIC_READS,
                jobs=self.jobs,
            )
            if any(
                data.get(key) != expected for key, expected in response_refs.items()
            ):
                raise ValueError("Mismatched response reference")
            self._remember(name, data)
            if name == "request_operation_approval":
                data["human_action"] = HUMAN_ACTIONS[data["state"]]
            return ToolResult(response.status_code, data)
        except (ValueError, ValidationError):
            if name == "execute_operation":
                return self._unknown(
                    args["workflow_id"], response.status_code, operation
                )
            if name == "get_workflow":
                self._forget(args["workflow_id"])
            return error_result("INVALID_RESPONSE", response.status_code)
