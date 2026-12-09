# SvaGrant

SvaGrant is a reusable identity orchestration and consent gateway intended to let AI agents coordinate identity-dependent tasks without unrestricted access to personal credentials. Its planned components are a citizen web interface, a backend gateway, an MCP server, and a demonstration environment with a synthetic issuer, wallet, and simulated service providers. The gateway currently exposes a health endpoint; the issuer publishes its development public key. The other service packages are skeletons.

SvaGrant is an independent research and engineering prototype. It is not affiliated with, endorsed by, or operated by UIDAI, NIC, any government hospital or the Government of India.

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
apps/             web and wallet browser apps (not implemented)
services/         synthetic-issuer, wallet-auth, hospital, attendant
packages/         shared TypeScript libraries
python/gateway/   Python gateway manifest, src, and tests
python/mcp-server/ MCP server placeholder
policies/         reviewed service policies
fixtures/         synthetic identity fixtures
tests/            system-wide e2e and privacy tests
infra/            infrastructure configuration
evaluation/       scenarios and results
docs/             specifications and design decisions
```

Each Node workspace keeps `src/` and `test/` beside its manifest. Each Python project uses a src layout and its own manifest and lock. Some listed directories are reserved for later tasks. Legacy root Python files and source-located smoke tests may remain until the user removes the obsolete paths listed in the P0-REPO report.
