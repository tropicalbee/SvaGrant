"""Exercise CLI startup and EOF cleanup using the SDK's actual memory streams."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import anyio
import httpx
import pytest
from conftest import AGENT, SUBJECT, TOKEN, FakeGateway
from mcp import ClientSession
from mcp.shared.memory import create_client_server_memory_streams

from svagrant_mcp import cli


def test_PRIV_05_cli_serves_sdk_and_closes_on_input_eof(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("SVAGRANT_AGENT_TOKEN", TOKEN)
    monkeypatch.setenv("SVAGRANT_GATEWAY_URL", "http://127.0.0.1:3000")
    monkeypatch.setenv("SVAGRANT_MCP_SUBJECT_REF", SUBJECT)
    monkeypatch.setenv("SVAGRANT_MCP_AGENT_REF", AGENT)
    names = []

    @asynccontextmanager
    async def memory_stdio() -> AsyncIterator[Any]:
        async with create_client_server_memory_streams() as (
            client_streams,
            server_streams,
        ):

            async def interact() -> None:
                async with ClientSession(
                    *client_streams, read_timeout_seconds=10
                ) as client:
                    await client.initialize()
                    names.extend(
                        tool.name for tool in (await client.list_tools()).tools
                    )
                await client_streams[1].aclose()

            async with anyio.create_task_group() as tasks:
                tasks.start_soon(interact)
                yield server_streams

    monkeypatch.setattr(cli, "stdio_server", memory_stdio)
    assert cli.main([], transport=httpx.MockTransport(FakeGateway().handle)) == 0
    assert len(names) == 13
    output = capsys.readouterr()
    assert output.out == "" and output.err == ""


def test_PRIV_05_cli_rejects_arguments_without_reflecting_them(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("SVAGRANT_AGENT_TOKEN", TOKEN)
    monkeypatch.setenv("SVAGRANT_GATEWAY_URL", "http://127.0.0.1:3000")
    monkeypatch.setenv("SVAGRANT_MCP_SUBJECT_REF", SUBJECT)

    @asynccontextmanager
    async def eof_stdio() -> AsyncIterator[Any]:
        async with create_client_server_memory_streams() as (client, server):
            await client[1].aclose()
            yield server

    monkeypatch.setattr(cli, "stdio_server", eof_stdio)
    assert cli.main(["TEST_PRIVATE_argument"]) == 1
    output = capsys.readouterr()
    assert output.out == ""
    assert output.err == "MCP startup or transport failed\n"
