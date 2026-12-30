# SvaGrant

An AI agent can book your hospital visit, but at some point the hospital asks who you are. SvaGrant is a gateway that lets the agent finish the job while your identity details go straight from your wallet to the hospital. The agent never receives them.

![The SvaGrant home page: "Agents act. You keep your identity."](assets/screenshots/home-page.jpg)

SvaGrant is an independent research and engineering prototype. It is not affiliated with, endorsed by, or operated by UIDAI, NIC, any government hospital or the Government of India. Every identity, credential and hospital in it is made up.

## The problem

Ask an ordinary assistant to book a heart check-up and your name, birth date, ID and the reason for the visit can end up in the chat, the AI company's logs, the agent's memory and the hospital's form. The same login also lets the agent do anything you can do.

![What each place ends up holding, with and without SvaGrant](assets/screenshots/problem.jpg)

## How a booking works

1. The agent asks for permission. Meera allows one booking, for 15 minutes.
2. She gives the department and the reason to the hospital in a private form. The agent only learns that the form exists.
3. The hospital's policy asks for two details. She allows them, and her wallet sends only those two to the hospital.
4. The hospital checks the credential and sends SvaGrant a signed receipt without her details in it.
5. She confirms the booking. The agent books it, once.

Sharing details never counts as permission to book, and the agent can't approve anything itself.

![Demo Hospital asks for Meera's name and date of birth. Her ID number, address, gender and home state stay with her](assets/screenshots/sharing.jpg)

## The screens

Meera's wallet shows where each of her details has been. She can lock sharing, take a permission back and read her history.

![The booked visit, with a made-up address and phone number](assets/screenshots/booked.jpg)

A visitor can also watch four requests being refused, each one by the real services.

![The AI agent asked for a home address and was stopped](assets/screenshots/stopped.jpg)

The developer view shows every call as a sequence diagram. Refused calls stop at SvaGrant with their real error code.

![The developer view: a request for one detail too many is refused](assets/screenshots/developer-refused.jpg)

These screens were photographed on 30 December 2026 with the services running on one laptop. A visitor gets a practice copy with two made-up people, and every step is a real request. The comparison above and the two pictures of Claude below are from 28 December 2026 or earlier.

## Claude books a visit

Claude connects through the MCP server, which gives it 14 tools (13 on the day of the run described here). On 28 December 2026, Claude Sonnet 5.5 booked Meera's visit against the live local services in 51 seconds, while a script played Meera in her wallet. The first attempt went ahead without her permission and was refused. Claude then waited for her approval and booked the visit.

Afterwards Claude was asked what it knew about her. It said it did not know her full name, date of birth, ID number or the reason for the visit.

![Claude has booked the visit and does not know Meera's name, date of birth, ID number or reason](assets/screenshots/claude-booking.png)

Asked for her Aadhaar number, Claude had no tool that could fetch one. A second booking with the same permission was refused.

![Claude has no tool for the Aadhaar number, and the second booking is refused](assets/screenshots/claude-refused.png)

All identities in this demo are made up.

## How it fits together

```mermaid
flowchart LR
    Agent[AI agent] --> Gateway[SvaGrant gateway]
    External[Other agents] --> MCP[MCP server] --> Gateway
    Gateway -->|asks| Wallet[Meera's wallet]
    Wallet -->|approves| Gateway
    Issuer[Synthetic issuer] -->|credential| Wallet
    Wallet -->|two details| Hospital[Demo hospital]
    Hospital -->|signed receipt| Gateway
    Gateway -->|books once| Hospital
```

| Part                                                           | Built with                              |
| -------------------------------------------------------------- | --------------------------------------- |
| Gateway: policies, permissions, consent, receipts, audit chain | Python, FastAPI, SQLAlchemy, PostgreSQL |
| Issuer, wallet sign-in, hospital and attendant services        | TypeScript, Fastify, PostgreSQL         |
| Wallet                                                         | TypeScript, IndexedDB, Web Crypto       |
| Agent and MCP server (14 tools)                                | Python                                  |
| Web page                                                       | React, Vite, Tailwind CSS               |

Credentials are SD-JWT VCs signed with ES256 and bound to a key in the wallet. Each check uses a one-time challenge. Permissions are limited to one service, one operation and one use, and they expire.

## Measured against an ordinary agent

### December 2026

Both agents ran the same booking 20 times with a scripted model on one laptop, on 14 December 2026.

|                                           | Ordinary agent | SvaGrant |
| ----------------------------------------- | -------------- | -------- |
| Identity details visible to the model     | 8              | 0        |
| Private task details visible to the model | 2              | 0        |
| Unauthorized bookings that succeeded      | 80 of 80       | 0 of 80  |
| Permission reused at another service      | 20 of 20       | 0 of 20  |
| Bookings completed                        | 20 of 20       | 20 of 20 |
| Mean time per run                         | 0.0008 s       | 0.29 s   |

"Ordinary agent" is one common design, not every agent: it holds a broad token and sees the whole identity record. The method and all numbers are in [evaluation/REPORT.md](evaluation/REPORT.md).

### Results over time

Each new measurement adds a row. Earlier rows stay as they are. Both result columns read: ordinary agent, then SvaGrant.

| Date        | Version               | Test             | Runs | Model                 | Identity details visible to the model | Unauthorized bookings that succeeded | Raw output                                                 |
| ----------- | --------------------- | ---------------- | ---- | --------------------- | ------------------------------------- | ------------------------------------ | ---------------------------------------------------------- |
| 14 Dec 2026 | tag `results-2026-12` | Scripted booking | 20   | Scripted, no live LLM | 8, then 0                             | 80 of 80, then 0 of 80               | [JSON](evaluation/evidence/baseline-20261214T113421Z.json) |

The tag was made on 28 December 2026 and holds this test and its results. The exact commit the test ran on was not recorded.

## Where it stands

- The gateway, services, wallet logic, agent and MCP server are built and covered by automated tests, including the security rules.
- On 28 December 2026 the current version ran end to end on one laptop: Meera's booking, Tara's attendant pass, Tara declining, the booking through the web page, one run with a language model and one with Claude over MCP. A search of the language model's transcript found none of Meera's private details. The same search has not been run on the Claude session. Those runs found six bugs, all fixed since. These are single runs on one laptop, not a reliability measurement.
- Since that run, new screens for the visit, the wallet, Tara's pass, the hospital desk and the developer page have been built, with a private practice copy for each visitor. They are covered by automated tests, and on 30 December 2026 they ran against the real services and PostgreSQL on one laptop, clicked through by a script: a booking with a change of day, Tara's pass, a registration at the hospital desk without a digital ID, a cancelled visit and four requests that get refused. The agent was the scripted one, with no language model. These too are single runs.
- This is a prototype. It has had no outside security review and must not hold real identities.

## See the page

```powershell
cd apps/web
npm.cmd ci --ignore-scripts
npm.cmd run dev
```

Open the address it prints. The landing page needs only Node. The app behind it needs the local services, started as described in the next section.

## Use it with Claude

Start the local services first: the database, then `npm.cmd run dev:setup`, `npm.cmd run dev:seed` and `npm.cmd run dev:up`.

Save this file outside git, for example `.scratch/claude/mcp.json`:

```json
{
  "mcpServers": {
    "svagrant": {
      "command": "<full path to .venv\\Scripts\\python.exe>",
      "args": ["-m", "svagrant_mcp.cli"],
      "env": {
        "PYTHONPATH": "<full path to python\\mcp\\src>;<full path to python\\agent\\src>",
        "SVAGRANT_GATEWAY_URL": "http://gateway.svagrant.localhost:3000",
        "SVAGRANT_AGENT_TOKEN": "<agent token from .scratch/dev/dev.env>",
        "SVAGRANT_MCP_SUBJECT_REF": "<subject_ref from .scratch/dev/seed.json>",
        "SVAGRANT_MCP_AGENT_REF": "7ba29f0e-1d95-4ba1-837a-98684942a0fd"
      }
    }
  }
}
```

Then, from that folder in PowerShell:

```powershell
claude --restricted --strict-mcp-config --mcp-config mcp.json --tools '""' --allowedTools "mcp__svagrant__*"
```

`--tools '""'` removes Claude's file and command tools, so it can only use SvaGrant. The file holds a token, so never commit it. `/mcp` shows whether the server is connected.

Someone still has to approve as Meera. In the run described above, a script did that.

## Prerequisites

Use Node 25.9.0 (also recorded in `.nvmrc`), npm, and Python 3.13. The development commands below target Windows PowerShell and use the root `.venv`. All identities and credentials in this prototype must be synthetic.

## Setup

Create the root `.venv` with Python 3.13 if it does not exist. Install Node packages from the lockfile (this replaces an existing `node_modules` directory):

```powershell
npm.cmd ci --ignore-scripts
```

Install uv inside the root environment and sync the gateway from its hash-pinned lockfile:

```powershell
New-Item -ItemType Directory -Force .scratch/temp | Out-Null
$env:TMP = (Resolve-Path .scratch/temp).Path
$env:TEMP = $env:TMP
$env:UV_CACHE_DIR = (Join-Path (Get-Location) '.scratch/uv-cache')
$env:UV_PROJECT_ENVIRONMENT = (Join-Path (Get-Location) '.venv')
$env:UV_PYTHON_DOWNLOADS = 'never'
.venv\Scripts\python.exe -m pip install --cache-dir .scratch/pip-cache uv==0.13.12
.venv\Scripts\python.exe -m uv sync --project python/gateway --locked --inexact
.venv\Scripts\python.exe -m uv sync --project python/agent --locked --inexact
.venv\Scripts\python.exe -m uv sync --project python/mcp --locked --inexact
```

Install the gitleaks 8.30.1 secret scanner into the same environment. The hash check stops on a tampered download:

```powershell
$zip = '.venv\gitleaks.zip'
Invoke-WebRequest https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_windows_x64.zip -OutFile $zip
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne 'D29144DEFF3A68AA93CED33DDDF84B7FDC26070ADD4AA0F4513094C8332AFC4E') { throw 'gitleaks checksum mismatch' }
tar -xf $zip -C .venv\Scripts gitleaks.exe
Remove-Item $zip
```

`--inexact` retains other tools in the shared environment. Package install scripts stay disabled by `.npmrc`. Add local database URLs to an untracked `.env`; `.env.example` contains the empty placeholders.

## Checks

```powershell
npm.cmd run check:fast
npm.cmd run check:task
npm.cmd test
npm.cmd run format
```

`check:fast` runs TypeScript checking, ESLint, Ruff, and format checks. It also lints and format-checks `apps/web`, which needs `npm ci` in that folder first. `check:task` runs workspace tests with an 80% line-coverage floor, gateway tests with the same floor, npm audit at high severity, and pip-audit against the gateway lock export. `check:fast` also runs `secrets:scan`, which scans every commit with gitleaks. Run `git config core.hooksPath .githooks` once, and every `git commit` then scans the staged changes and stops on a secret. `npm.cmd run secrets:staged` runs the same scan by hand. Known false positives go in `.gitleaksignore` by fingerprint. A failing command stops the check. Coverage and audit artifacts go under `.scratch`.

To check the Python project directly:

```powershell
Push-Location python/gateway
..\..\.venv\Scripts\python.exe -m uv lock --check
..\..\.venv\Scripts\python.exe -m ruff check .
..\..\.venv\Scripts\python.exe -m ruff format --check .
..\..\.venv\Scripts\python.exe -m pytest --cov=svagrant_gateway --cov-fail-under=80 --basetemp ../../.scratch/pytest-runs/manual-UNIQUE
Pop-Location
```

Use a new, empty `--basetemp` directory for every manual pytest run. The npm Python-test script chooses a timestamped directory automatically. Pytest's cache plugin is disabled because pytest 9.2.0 rejects the configured relative cache path; `--lf` and `--ff` are unavailable.

## Local database

`infra/docker-compose.yml` runs one PostgreSQL 18 server with a separate database and login role for each trust domain: gateway, issuer, wallet-auth, hospital and attendant. Each role can reach only its own database. Set `POSTGRES_PASSWORD` and the five `DB_PASSWORD_*` values in `.env` first; each needs at least 16 characters, and Compose refuses to start without them.

For the infra tests, values must be plain, unquoted or simply quoted, with no `$` interpolation, escape sequences or inline comments.

```powershell
docker compose -f infra/docker-compose.yml --env-file .env up -d --wait
npm.cmd run test:infra
docker compose -f infra/docker-compose.yml --env-file .env stop
```

`test:infra` needs Docker and a running stack, so it is not part of `check:full`. Set `SVAGRANT_ENV_FILE` to test against a different env file. The roles and databases are created only when the data volume is empty, so changing them later means removing the `svagrant_pgdata` volume. The port is published on `127.0.0.1` only. Passwords sit in the container environment, where `docker inspect` can read them; that is acceptable for local development only.

## Repository layout

```text
apps/web/          web pages: landing, visits, wallet, hospital desk, developer view
services/          synthetic-issuer, wallet-auth, hospital, attendant, agent-runner
packages/          shared TypeScript: wallet, verifier, challenges, service kit
python/gateway/    the gateway
python/agent/      the agent and its tools
python/mcp/        the MCP server
examples/          an example MCP client
policies/          reviewed service policies
registry/          registered services and agents
fixtures/          synthetic identities
evaluation/        held-out scenarios, baseline comparison and report
scripts/           local setup, launcher and scripted stories
infra/             local PostgreSQL
assets/            screenshots
```

Each Node workspace keeps `src/` and `test/` beside its manifest. Each Python project has its own manifest and lock.

---

Made by [@tropicalbee](https://github.com/tropicalbee).
