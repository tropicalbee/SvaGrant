# SvaGrant

An AI agent can book your hospital visit, but at some point the hospital asks who you are. SvaGrant is a gateway that lets the agent finish the job while your identity details go straight from your wallet to the hospital. The agent never receives them.

![The SvaGrant home page: "Agents act. You keep your identity."](assets/screenshots/home.jpg)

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

![The booking demo: agent activity, who talks to whom, and Meera's approval](assets/screenshots/booking.jpg)

## The screens

Meera's wallet shows where each of her details has been. She can lock sharing, take a permission back and read her history.

![Meera's wallet](assets/screenshots/wallet.jpg)

The developer view shows every call as a sequence diagram. Refused calls stop at SvaGrant with their real error code.

![The developer view with a refused request for the identity number](assets/screenshots/developer.jpg)

The wallet and developer screens use sample data. The booking demo runs against the local backend when it is up, and plays a scripted example when it is not. A badge on the panel says which.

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
| Agent and MCP server (13 tools)                                | Python                                  |
| Web page                                                       | React, Vite, Tailwind CSS               |

Credentials are SD-JWT VCs signed with ES256 and bound to a key in the wallet. Each check uses a one-time challenge. Permissions are limited to one service, one operation and one use, and they expire.

## Measured against an ordinary agent

Both agents ran the same booking 20 times with a scripted model on one laptop.

|                                           | Ordinary agent | SvaGrant |
| ----------------------------------------- | -------------- | -------- |
| Identity details visible to the model     | 8              | 0        |
| Private task details visible to the model | 2              | 0        |
| Unauthorized bookings that succeeded      | 80 of 80       | 0 of 80  |
| Permission reused at another service      | 20 of 20       | 0 of 20  |
| Bookings completed                        | 20 of 20       | 20 of 20 |
| Mean time per run                         | 0.0008 s       | 0.29 s   |

"Ordinary agent" is one common design, not every agent: it holds a broad token and sees the whole identity record. The method and all numbers are in [evaluation/REPORT.md](evaluation/REPORT.md).

## Where it stands

- The gateway, services, wallet logic, agent and MCP server are built and covered by automated tests, including the security rules.
- A language model booked an appointment through the full local stack on 6 December 2026. The backend has changed a lot since, and the current version has not yet been run end to end.
- The connection between the web page and the live backend is new. It is tested against a stand-in backend only.
- Tara's attendant pass and registration by hospital staff work in the backend and have no full screens yet.
- This is a prototype. It has had no outside security review and must not hold real identities.

## See the page

```powershell
cd apps/web
npm.cmd ci --ignore-scripts
npm.cmd run dev
```

Open the address it prints. This needs only Node, and plays the scripted example.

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

`check:fast` runs TypeScript checking, ESLint, Ruff, and format checks. `check:task` runs workspace tests with an 80% line-coverage floor, gateway tests with the same floor, npm audit at high severity, and pip-audit against the gateway lock export. `check:fast` also runs `secrets:scan`, which scans every commit with gitleaks. Run `git config core.hooksPath .githooks` once, and every `git commit` then scans the staged changes and stops on a secret. `npm.cmd run secrets:staged` runs the same scan by hand. Known false positives go in `.gitleaksignore` by fingerprint. A failing command stops the check. Coverage and audit artifacts go under `.scratch`.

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
apps/web/          web page: demo, wallet and developer screens
services/          synthetic-issuer, wallet-auth, hospital, attendant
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
