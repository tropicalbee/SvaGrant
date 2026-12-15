"""Real SDK memory transports and a fake only at the gateway HTTP boundary."""

import json
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from uuid import UUID

import anyio
import httpx
import pytest
from mcp import ClientSession
from mcp.shared.memory import create_client_server_memory_streams
from svagrant_agent.tools import Gateway

from svagrant_mcp.server import build_server

WORKFLOW = "cb891214-e44b-4627-88e6-cfe19339ec7b"
SUBJECT = "41fc7118-5e75-43f1-8fa0-3aee47122ab4"
GRANT = "1f938d4c-411e-48c5-8774-837a75cf1abf"
CONSENT = "acc96ee9-764a-4cf1-8373-3bc88488a202"
EXECUTION = "dd02d9dd-42f8-44e6-9a99-baa7eb792abd"
CHALLENGE = "1cd08c0f-cffe-4eb7-9883-be07fdff296a"
SERVICE_SUBJECT = "1da09adb-fd3f-477b-aaeb-71961ad16db2"
NONCE = "TEST_PRIVATE_NONCE_P5_MCP"
AGENT = "7c1e3b7a-5a0f-4c8e-9d52-0f4b1d6e2a93"
TOKEN = "sga_" + "a" * 43
READ = {"service_id": "demo-hospital", "operation": "book_appointment"}
OPERATION = {"workflow_id": WORKFLOW, "operation": "book_appointment"}


class FakeGateway:
    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.state = "READY_FOR_EXECUTION"
        self.error = False
        self.error_code = "POLICY_DENIED"
        self.decoding_error = False
        self.display_name = "Demo Hospital"
        self.identities = json.loads(Path("fixtures/identities.test.json").read_text())
        self.whoami: Callable[[httpx.Request], httpx.Response] = lambda request: (
            httpx.Response(200, json={"principal_ref": AGENT, "kind": "agent"})
        )

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.url.path == "/api/v1/agent/whoami":
            return self.whoami(request)
        if self.decoding_error:
            raise httpx.DecodingError(NONCE)
        private = {
            "identities": self.identities,
            "nonce": NONCE,
            "verifier_challenge_ref": CHALLENGE,
            "service_subject_ref": SERVICE_SUBJECT,
        }
        if self.error:
            return httpx.Response(
                403,
                json={
                    "error": {"code": self.error_code, "message": json.dumps(private)},
                    "private": private,
                },
                headers={"x-private": NONCE},
            )
        path = request.url.path
        if path == "/api/v1/services":
            body: dict[str, Any] = {
                "items": [
                    {
                        "service_id": "demo-hospital",
                        "display_name": self.display_name,
                        "type": "HOSPITAL",
                        "status": "ACTIVE",
                        "operations": ["book_appointment"],
                        "policy_version": "1.0.0",
                        "accepted_issuers": ["https://issuer.synthetic.test"],
                        "diagnostics": private,
                    }
                ],
                "next_cursor": None,
            }
        elif path.endswith("/requirements"):
            body = {
                "service_id": "demo-hospital",
                "operation": "book_appointment",
                "policy_version": "1.0.0",
                "credential_type": "demo.identity.v1",
                "required_claims": ["full_name", "date_of_birth"],
                "accepted_issuers": ["https://issuer.synthetic.test"],
                "holder_binding_required": True,
            }
        elif path.endswith("/alternatives"):
            body = {
                "items": [{"method": "assisted_manual", "diagnostics": private}],
                "next_cursor": None,
            }
        elif path == "/api/v1/workflows" or path.endswith(WORKFLOW):
            state = "DRAFT" if request.method == "POST" else self.state
            body = {
                "workflow_id": WORKFLOW,
                "state": state,
                "operations": [
                    {
                        "operation_ref": GRANT,
                        "service_id": "demo-hospital",
                        "operation": "book_appointment",
                        "state": state,
                        "diagnostics": private,
                    }
                ],
            }
        elif path.endswith("/delegations/request"):
            body = {
                "grant_id": GRANT,
                "workflow_id": WORKFLOW,
                "status": "PROPOSED",
                "purpose": NONCE,
            }
        elif path.endswith("/consents/request"):
            body = {
                "request_id": CONSENT,
                "workflow_id": WORKFLOW,
                "status": "PENDING",
                "requested_claims": ["full_name", "date_of_birth"],
                "verifier_challenge_ref": CHALLENGE,
            }
        else:
            body = {
                "execution_id": EXECUTION,
                "workflow_id": WORKFLOW,
                "operation": "book_appointment",
                "state": "SUCCEEDED",
                "updated_at": "2026-12-05T00:00:00Z",
                "service_subject_ref": SERVICE_SUBJECT,
            }
        body["diagnostics"] = private
        status = (
            201
            if request.method == "POST"
            and path
            in {
                "/api/v1/workflows",
                "/api/v1/delegations/request",
                "/api/v1/consents/request",
            }
            else 200
        )
        return httpx.Response(status, json=body, headers={"x-private": NONCE})


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.fixture
def fake() -> FakeGateway:
    return FakeGateway()


@pytest.fixture
def gateway(fake: FakeGateway) -> Iterator[Gateway]:
    gateway = Gateway(
        "http://gateway.svagrant.localhost:3000",
        TOKEN,
        UUID(SUBJECT),
        transport=httpx.MockTransport(fake.handle),
    )
    yield gateway
    gateway.close()


@asynccontextmanager
async def session(gateway: Gateway) -> AsyncIterator[ClientSession]:
    server = build_server(gateway)
    async with create_client_server_memory_streams() as (
        client_streams,
        server_streams,
    ):
        async with anyio.create_task_group() as tasks:
            tasks.start_soon(
                server.run, *server_streams, server.create_initialization_options()
            )
            async with ClientSession(
                *client_streams, read_timeout_seconds=10
            ) as client:
                await client.initialize()
                yield client
            tasks.cancel_scope.cancel()
