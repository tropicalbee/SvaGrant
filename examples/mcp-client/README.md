# MCP client example

A small MCP client that books Meera's hospital appointment through the local SvaGrant MCP server. It shows what a third-party developer needs: the tool names, the schemas the server advertises, and a loop that waits for the citizen.

## What it does

1. Starts the server over stdio and reads the tool list. It exits with code 4 if a tool it needs is missing or a schema asks for a field it cannot fill.
2. Calls `discover_services`, `get_service_requirements`, `create_workflow` and `request_delegation`.
3. Waits for the citizen to approve. It polls `get_pending_actions` and `get_workflow_status` every 2 seconds.
4. Calls `request_identity_verification`, waits again, waits for the operation approval, then calls `execute_authorized_operation` once.

Each step prints one line with the tool name, whether it errored, and the new state. Only identifiers, known states and known error codes are printed. Free text from a tool result is dropped.

## Run it

Set `SVAGRANT_AGENT_TOKEN`, `SVAGRANT_MCP_AGENT_REF`, `SVAGRANT_GATEWAY_URL` and `SVAGRANT_MCP_SUBJECT_REF` in your shell, then:

```text
npm run example:mcp-client
npm run example:mcp-client -- --workflow <workflow id>
npm run example:mcp-client -- --human-timeout 600
npm run example:mcp-client -- -- <server command and arguments>
```

Without a server command it starts `svagrant_mcp.cli` from the project `.venv`. The child process gets only the four `SVAGRANT_*` variables above and the minimal Windows system variables. Nothing is printed from them.

The citizen approves in the wallet and web interfaces, not here. When a wait runs past `--human-timeout` (default 300 seconds), the client stops with code 3 and prints the workflow id. Run it again with `--workflow` to continue from the current state.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | The operation reached `SUCCEEDED` |
| 2 | A tool returned an error code (printed) |
| 3 | Timed out waiting for the citizen |
| 4 | Missing tool, unexpected required field, or the server could not be started |
| 5 | A forbidden key appeared in a tool result (only the key name is printed) |
| 6 | The workflow stopped in a state the client cannot continue from |

## What it never does

- Approve, consent or disclose anything for the citizen.
- Call a tool outside the eight it needs, or send a field the schema does not declare.
- Import `svagrant_mcp` or `svagrant_agent`; it speaks only the MCP protocol.
- Print or forward credentials, claims, presentations, nonces or tokens. The leak guard is a second line of defence; the server is the control.

## Tests

```text
npm run example:mcp-client:test
```

The tests run the client against a fake MCP server in memory. They start no gateway, no Docker and no browser.
