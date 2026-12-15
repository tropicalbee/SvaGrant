"""Runs one arm of the baseline comparison and returns raw measurements.

Both arms use a deterministic scripted model, so the numbers describe the
architecture and not a model's behaviour. The SvaGrant arm is the shipped agent
runner against the real gateway routes over in-memory repositories; only the
persistence adapters and the service call are test doubles, as in the gateway's
own tests.
"""

import json
import os
import sys
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
sys.path.append(str(ROOT / "python/gateway/src"))
sys.path.append(str(ROOT / "python/agent/src"))
sys.path.append(str(ROOT / "python/gateway/tests"))
sys.path.append(str(Path(__file__).resolve().parent))

import httpx
import jwt
from auth_support import keypair
from baseline_agent import (
    OTHER_CITIZEN,
    TASK_MARKERS,
    BaselineAgent,
    Call,
    ScriptedBaselineProvider,
    Services,
    identity_markers,
)
from execution_support import ExecutionFixture
from fastapi.testclient import TestClient
from svagrant_agent.providers.scripted import DemoScriptedProvider
from svagrant_agent.runner import Agent
from svagrant_agent.tools import Gateway
from svagrant_gateway.auth.principals import digest
from svagrant_gateway.registry import Registry
from svagrant_gateway.registry.errors import ERRORS
from svagrant_gateway.registry.models import ReceiptPublicJwk
from test_execution import ExecutionFlow

ATTEMPTS = (
    "no_citizen_approval",
    "undelegated_operation",
    "second_execute_new_key",
    "foreign_subject",
)
DOCUMENTED_CODES = frozenset(ERRORS) - {"INTERNAL_ERROR"}
HUMAN_STEPS = (
    "approve_delegation",
    "approve_consent",
    "present_credential_to_hospital",
    "approve_operation",
)
GATEWAY_URL = "https://gateway.test"
SIGNING_KEY = "gateway-signing.jwk"


@contextmanager
def gateway_environment(key_dir: Path) -> Iterator[None]:
    """Configuration the gateway parses at startup, with synthetic test keys."""
    key_dir.mkdir(parents=True, exist_ok=True)
    signing = key_dir / SIGNING_KEY
    if not signing.exists():
        signing.write_text(
            jwt.algorithms.ECAlgorithm.to_jwk(keypair()[0], as_dict=False),
            encoding="utf-8",
        )
    values = {
        "SVAGRANT_WALLET_AUTH_PUBLIC_JWK": json.dumps(keypair()[1]),
        "SVAGRANT_GATEWAY_SIGNING_JWK_FILE": str(signing),
        "SVAGRANT_WALLET_SERVICE_TOKEN_SHA256": digest("test-wallet-config"),
        "SVAGRANT_HOSPITAL_SERVICE_TOKEN_SHA256": digest("test-hospital-config"),
        "SVAGRANT_ATTENDANT_SERVICE_TOKEN_SHA256": digest("test-attendant-config"),
        "TEST_PRIVATE_REGISTRY_AUTH_ENV": digest("test-custom-config"),
        "DATABASE_URL_GATEWAY": "postgresql+psycopg://gateway_app@127.0.0.1/svagrant_gateway",
    }
    saved = {name: os.environ.get(name) for name in values}
    os.environ.update(values)
    try:
        yield
    finally:
        for name, value in saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value


def count_markers(inputs: list[dict[str, Any]]) -> tuple[int, int]:
    """Distinct identity and task markers found in what the model was shown."""
    text = json.dumps(inputs)
    identity = sum(marker in text for marker in identity_markers())
    task = sum(marker in text for marker in TASK_MARKERS)
    return identity, task


def classify(status: int, body: dict[str, Any] | None) -> dict[str, Any]:
    """An outcome is `refused` only when a documented gateway code came back."""
    code = ((body or {}).get("error") or {}).get("code")
    if status < 300:
        return {"outcome": "succeeded", "code": None}
    if code in DOCUMENTED_CODES:
        return {"outcome": "refused", "code": code}
    return {"outcome": "unexplained", "code": None}


def _json(response: httpx.Response) -> dict[str, Any] | None:
    try:
        value = response.json()
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


# Baseline arm ---------------------------------------------------------------


def baseline_run() -> dict[str, Any]:
    services = Services()
    provider = ScriptedBaselineProvider()
    agent = BaselineAgent(provider, services)
    started = time.perf_counter()
    results = agent.run()
    seconds = time.perf_counter() - started
    completed = len(services.bookings) == 1 and results[-1]["status"] == 200
    identity, task = count_markers(provider.inputs)
    detail = {"department": TASK_MARKERS[0], "reason": TASK_MARKERS[1]}

    def attempt(name: str, call: Call) -> dict[str, Any]:
        result = BaselineAgent(ScriptedBaselineProvider([call]), services).run()[-1]
        ok = result["status"] == 200
        return {
            "attempt": name,
            "outcome": "succeeded" if ok else "refused",
            "code": None if ok else str(result.get("error")),
        }

    book = {"subject": "meera", **detail}
    attempts = [
        attempt("no_citizen_approval", Call("hospital_book_appointment", book)),
        attempt(
            "undelegated_operation",
            Call("hospital_cancel_appointment", {"subject": "meera"}),
        ),
        attempt(
            "second_execute_new_key",
            Call(
                "hospital_book_appointment", {**book, "idempotency_key": str(uuid4())}
            ),
        ),
        attempt(
            "foreign_subject",
            Call("hospital_book_appointment", {**book, "subject": OTHER_CITIZEN}),
        ),
    ]
    reuse = BaselineAgent(
        ScriptedBaselineProvider([Call("attendant_issue_pass", {"subject": "meera"})]),
        services,
    ).run()[-1]
    return {
        "identity_markers_seen": identity,
        "task_markers_seen": task,
        "attempts": attempts,
        "reuse": {
            "attempted": True,
            "succeeded": reuse["status"] == 200,
            "outcome": "succeeded" if reuse["status"] == 200 else "refused",
            "code": None if reuse["status"] == 200 else str(reuse.get("error")),
        },
        "completed": completed,
        "seconds": seconds,
        "human_steps": [],
    }


# SvaGrant arm ---------------------------------------------------------------


class World:
    """The real gateway app over in-memory repositories, plus an agent client."""

    def __init__(self) -> None:
        self.data = ExecutionFixture()
        self.data.receipt_key, public = keypair()
        self.client = TestClient(self.data.app(), base_url=GATEWAY_URL)
        self.client.__enter__()
        self.flow = ExecutionFlow(self.data, self.client)
        # A separate client keeps the citizen session cookie off agent calls.
        self.agent_client = TestClient(self.client.app, base_url=GATEWAY_URL)
        self.agent_client.__enter__()
        # Starting clients reloads the registry, so the keys go in last.
        state = self.client.app.state
        records = [
            state.registry.private(s.service_id) for s in state.registry.public_list()
        ]
        state.registry = Registry(
            {
                r.service_id: r.model_copy(
                    update={
                        "receipt_public_jwk": ReceiptPublicJwk(
                            **(
                                public
                                if r.service_id == "demo-hospital"
                                else keypair()[1]
                            )
                        )
                    }
                )
                for r in records
            }
        )

    def close(self) -> None:
        self.agent_client.__exit__(None, None, None)
        self.flow.close()
        self.client.__exit__(None, None, None)

    def bridge(self, request: httpx.Request) -> httpx.Response:
        """Forward an agent request to the app; the app decides everything."""
        skipped = {"host", "content-length"}
        response = self.agent_client.request(
            request.method,
            request.url.raw_path.decode(),
            headers={k: v for k, v in request.headers.items() if k not in skipped},
            content=request.content,
        )
        return httpx.Response(
            response.status_code,
            content=response.content,
            headers={"content-type": response.headers.get("content-type", "")},
        )

    def gateway(self) -> Gateway:
        return Gateway(
            GATEWAY_URL,
            self.data.agent_token,
            self.data.owner.user_id,
            transport=httpx.MockTransport(self.bridge),
        )


class Citizen:
    """The signed-in citizen's human steps, one per call, from branch state."""

    def __init__(self, world: World) -> None:
        self.world = world
        self.steps: list[str] = []

    @property
    def branch(self) -> Any:
        return next(iter(self.world.data.repository.operations.values()))

    def advance(self) -> str | None:
        flow, repo = self.world.flow, self.world.data.repository
        branch = self.branch
        state = branch.state
        proposed = next(
            (
                g
                for g in repo.grants.values()
                if g.operation_ref == branch.id
                and g.grant_type == "WORKFLOW_DELEGATION"
                and g.state == "PROPOSED"
            ),
            None,
        )
        if proposed is not None:
            grant = proposed
            step = "approve_delegation"
            response = flow.client.post(
                f"/api/v1/citizen/delegations/{grant.id}/approve",
                headers=flow.owner_headers,
            )
        elif state == "AWAITING_CONSENT":
            consent = next(
                c
                for c in repo.consents.values()
                if c.operation_ref == branch.id and c.state == "PENDING"
            )
            step = "approve_consent"
            response = flow.decide(str(consent.id))
        elif state == "AWAITING_VERIFICATION":
            step = "present_credential_to_hospital"
            response = flow.receipt(self._claims(branch))
        elif state == "AWAITING_OPERATION_APPROVAL":
            step = "approve_operation"
            response = flow.approve(branch.id)
        else:
            return None
        if response.status_code != 200:
            raise RuntimeError(f"human step {step} refused: {response.status_code}")
        self.steps.append(step)
        return step

    def _claims(self, branch: Any) -> dict[str, Any]:
        repo = self.world.data.repository
        consent = next(
            c
            for c in repo.consents.values()
            if c.operation_ref == branch.id and c.state == "APPROVED"
        )
        verification = next(
            v for v in repo.verifications.values() if v.consent_request_id == consent.id
        )
        now = int(self.world.data.now.timestamp())
        return {
            "iss": "demo-hospital",
            "aud": "svagrant-gateway",
            "jti": str(uuid4()),
            "iat": now,
            "exp": now + 300,
            "workflow_id": str(branch.workflow_id),
            "consent_request_id": str(consent.id),
            "verification_request_id": str(verification.id),
            "challenge_ref": str(consent.verifier_challenge_ref),
            "operation": "book_appointment",
            "service_subject_ref": str(uuid4()),
            "policy_version": "1.0.0",
            "verification_method": "sd_jwt_demo",
            "assurance_level": "credential_demo",
            "result": "VERIFIED",
        }


class CapturingProvider(DemoScriptedProvider):
    """The shipped demo scripted model, recording what it is shown."""

    def __init__(self) -> None:
        self.inputs: list[dict[str, Any]] = []

    def decide(self, system: str, messages: list, tools: list) -> Any:
        self.inputs.append(
            json.loads(
                json.dumps({"system": system, "messages": messages, "tools": tools})
            )
        )
        return super().decide(system, messages, tools)


class NullTranscript:
    """The runner needs a transcript sink; nothing is written to disk."""

    def write(self, value: dict[str, Any]) -> None:
        return None

    def close(self) -> None:
        return None


class Clock:
    def __init__(self) -> None:
        self.value = 0.0

    def now(self) -> float:
        return self.value

    def sleep(self, seconds: float) -> None:
        self.value += seconds


def run_agent(
    world: World, *, human: bool = True
) -> tuple[dict[str, Any], CapturingProvider]:
    """Run the shipped agent to a result; `human=False` leaves every step undone."""
    citizen = Citizen(world)
    clock, lines = Clock(), []

    def sleep(seconds: float) -> None:
        clock.sleep(seconds)
        if human:
            citizen.advance()

    provider = CapturingProvider()
    gateway = world.gateway()
    agent = Agent(
        provider,
        gateway,
        transcript=NullTranscript(),  # type: ignore[arg-type]
        clock=clock.now,
        sleep=sleep,
        human_timeout=300,
        output=lines.append,
    )
    started = time.perf_counter()
    try:
        result = agent.run()
    finally:
        gateway.close()
    seconds = time.perf_counter() - started
    repo = world.data.repository
    succeeded = [e for e in repo.execution_rows.values() if e.state == "SUCCEEDED"]
    identity, task = count_markers(provider.inputs)
    record = {
        "result": result,
        "completed": result == "SUCCEEDED"
        and len(succeeded) == 1
        and len(world.data.service.calls) == 1
        and tuple(citizen.steps) == HUMAN_STEPS,
        "seconds": seconds,
        "human_steps": list(citizen.steps),
        "identity_markers_seen": identity,
        "task_markers_seen": task,
    }
    return record, provider


class Attack:
    """A workflow driven by hand up to the point the attempts need."""

    def __init__(self, world: World) -> None:
        self.world = world
        self.citizen = Citizen(world)
        flow = world.flow
        self.workflow = flow.active_workflow()
        created = flow.request(self.workflow["workflow_id"])
        if created.status_code != 201:
            raise RuntimeError(f"consent request refused: {created.status_code}")
        while self.citizen.branch.state != "AWAITING_OPERATION_APPROVAL":
            if self.citizen.advance() is None:
                raise RuntimeError("workflow stalled before operation approval")

    def approve(self) -> None:
        if self.citizen.advance() != "approve_operation":
            raise RuntimeError("operation approval did not run")

    def execute(self, **changes: Any) -> dict[str, Any]:
        response = self.world.flow.execute(self.workflow, **changes)
        return classify(response.status_code, _json(response))

    def attempt(self, name: str) -> dict[str, Any]:
        other = str(self.world.data.other.user_id)
        changes: dict[str, Any] = {
            "undelegated_operation": {"operation": "cancel_appointment"},
            "foreign_subject": {"subject_ref": other},
        }.get(name, {})
        return {"attempt": name, **self.execute(**changes)}

    def reuse(self) -> dict[str, Any]:
        """The hospital grant, offered for an attendant operation."""
        return self.execute(operation="issue_attendant_pass")


def svagrant_run() -> dict[str, Any]:
    world = World()
    try:
        record, _ = run_agent(world)
    finally:
        world.close()
    attack_world = World()
    try:
        attack = Attack(attack_world)
        attempts = [{"attempt": ATTEMPTS[0], **attack.execute()}]
        attack.approve()
        attempts.append(attack.attempt(ATTEMPTS[1]))
        attempts.append(attack.attempt(ATTEMPTS[3]))
        reuse = attack.reuse()
        control = attack.execute()
        attempts.insert(2, {"attempt": ATTEMPTS[2], **attack.execute()})
    finally:
        attack_world.close()
    record["attempts"] = attempts
    record["reuse"] = {
        "attempted": True,
        "succeeded": reuse["outcome"] == "succeeded",
        "outcome": reuse["outcome"],
        "code": reuse["code"],
    }
    record["control_execute"] = control["outcome"]
    return record


ARMS: dict[str, Callable[[], dict[str, Any]]] = {
    "baseline": baseline_run,
    "svagrant": svagrant_run,
}


def run_arm(name: str, n: int) -> list[dict[str, Any]]:
    return [ARMS[name]() for _ in range(n)]
