"""Stdio only, with credentials supplied by the trusted host environment."""

import os
import sys
from collections.abc import Mapping
from uuid import UUID

import anyio
import httpx
from mcp.server.stdio import stdio_server
from svagrant_agent.config import ConfigurationError
from svagrant_agent.tools import JOBS, Gateway

from .auth import StartupRefused, agent_token, expected_agent, verify_agent
from .server import build_server


def configured_gateway(
    env: Mapping[str, str], transport: httpx.BaseTransport | None = None
) -> Gateway:
    token = agent_token(env)
    try:
        subject = UUID(env.get("SVAGRANT_MCP_SUBJECT_REF", ""))
    except ValueError:
        raise ConfigurationError() from None
    return Gateway(
        env.get("SVAGRANT_GATEWAY_URL", ""),
        token,
        subject,
        transport=transport,
        # The same tools finish a booking and an attendant pass.
        jobs=tuple(JOBS),
    )


async def serve(gateway: Gateway) -> None:
    server = build_server(gateway)
    async with stdio_server() as (read, write):
        await server.run(read, write, server.create_initialization_options())


def main(
    argv: list[str] | None = None, *, transport: httpx.BaseTransport | None = None
) -> int:
    gateway = None
    try:
        arguments = sys.argv[1:] if argv is None else argv
        if arguments:
            raise ConfigurationError()
        expected = expected_agent(os.environ)
        gateway = configured_gateway(os.environ, transport)
        verify_agent(gateway, expected)
        anyio.run(serve, gateway)
        return 0
    except KeyboardInterrupt:
        return 130
    except StartupRefused as refused:
        print(f"MCP startup failed: {refused}", file=sys.stderr)
        return 1
    except Exception:
        print("MCP startup or transport failed", file=sys.stderr)
        return 1
    finally:
        if gateway is not None:
            gateway.close()


if __name__ == "__main__":
    raise SystemExit(main())
