"""Stdio only, with credentials supplied by the trusted host environment."""

import os
import sys
from collections.abc import Mapping
from uuid import UUID

import anyio
from mcp.server.stdio import stdio_server
from svagrant_agent.config import ConfigurationError
from svagrant_agent.tools import Gateway

from .server import build_server


def configured_gateway(env: Mapping[str, str]) -> Gateway:
    try:
        subject = UUID(env.get("SVAGRANT_MCP_SUBJECT_REF", ""))
    except ValueError:
        raise ConfigurationError() from None
    return Gateway(
        env.get("SVAGRANT_GATEWAY_URL", ""),
        env.get("SVAGRANT_AGENT_TOKEN", ""),
        subject,
    )


async def serve(gateway: Gateway) -> None:
    server = build_server(gateway)
    async with stdio_server() as (read, write):
        await server.run(read, write, server.create_initialization_options())


def main(argv: list[str] | None = None) -> int:
    gateway = None
    try:
        arguments = sys.argv[1:] if argv is None else argv
        if arguments:
            raise ConfigurationError()
        gateway = configured_gateway(os.environ)
        anyio.run(serve, gateway)
        return 0
    except KeyboardInterrupt:
        return 130
    except Exception:
        print("MCP startup or transport failed", file=sys.stderr)
        return 1
    finally:
        if gateway is not None:
            gateway.close()


if __name__ == "__main__":
    raise SystemExit(main())
