# Setup

This guide goes from a fresh clone to a booked visit on your own computer, and then covers the checks and the connection to Claude.

The commands are for Windows PowerShell and run from the repository root unless a step says otherwise. They were last tried on a clean copy on Windows 11 on 30 December 2026. The scripts also look for the macOS and Linux paths, but nobody has tried them there.

`npm.cmd` is used because PowerShell can block plain `npm`.

## What you need

| Tool           | Version                     | Used for                        |
| -------------- | --------------------------- | ------------------------------- |
| Git            | any recent                  | cloning                         |
| Node.js        | 25.9.0, also in `.nvmrc`    | services, wallet and web page   |
| Python         | 3.13                        | gateway, agent and MCP server   |
| Docker Desktop | any recent, and running     | the local PostgreSQL database   |
| Free ports     | 3000 to 3006, 5173 and 5432 | services, web page and database |

Use only made-up identities. This is a prototype.

## Only the landing page

It needs Node and nothing else:

```powershell
git clone https://github.com/tropicalbee/SvaGrant.git
cd SvaGrant
npm.cmd ci --ignore-scripts --prefix apps/web
npm.cmd run dev --prefix apps/web
```

Open <http://localhost:5173>. Booking a visit needs the services below.

## The whole app

### 1. Clone and install the Node packages

```powershell
git clone https://github.com/tropicalbee/SvaGrant.git
cd SvaGrant
npm.cmd ci --ignore-scripts
npm.cmd ci --ignore-scripts --prefix apps/web
```

### 2. Install the Python packages

Everything goes into a `.venv` folder in the repository. The last line installs the gateway's own code, which the lockfile leaves out.

```powershell
py -3.13 -m venv .venv
$env:UV_PROJECT_ENVIRONMENT = "$PWD\.venv"
.venv\Scripts\python.exe -m pip install uv==0.13.12
.venv\Scripts\python.exe -m uv sync --project python/gateway --locked --inexact
.venv\Scripts\python.exe -m uv sync --project python/agent --locked --inexact
.venv\Scripts\python.exe -m uv sync --project python/mcp --locked --inexact
.venv\Scripts\python.exe -m uv pip install --no-deps -e python/gateway
```

### 3. Create the local settings

```powershell
npm.cmd run dev:setup
```

This writes new passwords, tokens and keys to `.scratch/dev/`, which Git ignores. It prints only their names. You do not have to fill in `.env`.

### 4. Start the database

```powershell
docker compose -f infra/docker-compose.yml --env-file .scratch/dev/dev.env up -d --wait
```

One PostgreSQL 18 server holds a separate database and login for each service. It listens on `127.0.0.1` only.

### 5. Create the tables and the made-up people

```powershell
$env:DATABASE_URL_GATEWAY = (Select-String '^DATABASE_URL_GATEWAY=(.+)$' .scratch\dev\dev.env).Matches[0].Groups[1].Value
.venv\Scripts\python.exe -m alembic -c python/gateway/alembic.ini upgrade head
npm.cmd run dev:seed
```

The first line reads the gateway's database address from the settings. `alembic` prints nothing when it works. The seed ends with `Development seed ready`.

### 6. Start the services

```powershell
npm.cmd run dev:up
```

Wait for `Development services healthy` and leave this window open.

### 7. Start the web page

In a second window, in the same folder:

```powershell
npm.cmd run dev --prefix apps/web
```

Open <http://localhost:5173> and choose "Try it as Meera". You get a practice copy with two made-up people, and the page shows their password. The agent is a scripted one, so you need no API key.

## Stopping and starting again

Press Ctrl+C in both windows, then stop the database. Its data stays.

```powershell
docker compose -f infra/docker-compose.yml --env-file .scratch/dev/dev.env stop
```

The next time, only steps 4, 6 and 7 are needed. After pulling new code, repeat steps 1, 2 and 5 as well.

## Use a language model as the agent

Set the provider in the window that runs `dev:up`, before you start it. `.env.example` lists the providers and their settings.

```powershell
$env:SVAGRANT_AGENT_PROVIDER = 'openai_compatible'
$env:LLM_PREFERRED = 'groq'
$env:LLM_GROQ_API_KEY = '<your key>'
```

## Connect Claude

Start the services first. Then save this file where Git does not see it, for example as `.scratch/claude/mcp.json`:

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

From that folder in PowerShell:

```powershell
claude --restricted --strict-mcp-config --mcp-config mcp.json --tools '""' --allowedTools "mcp__svagrant__*"
```

`--tools '""'` removes Claude's file and command tools, so it can only use SvaGrant. The file holds a token, so never commit it. `/mcp` shows whether the server is connected. That takes a few seconds: a request sent before it finds no SvaGrant tools.

Someone still has to approve as Meera. In the run described in the README, a script did that.

## Checks

The secret scan needs gitleaks 8.30.1 in the same environment. The hash check stops on a tampered download:

```powershell
$zip = '.venv\gitleaks.zip'
Invoke-WebRequest https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_windows_x64.zip -OutFile $zip
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne 'D29144DEFF3A68AA93CED33DDDF84B7FDC26070ADD4AA0F4513094C8332AFC4E') { throw 'gitleaks checksum mismatch' }
tar -xf $zip -C .venv\Scripts gitleaks.exe
Remove-Item $zip
```

Run this once, so that every `git commit` scans the staged changes and stops on a secret:

```powershell
git config core.hooksPath .githooks
```

| Command                                                  | What it does                                                                                                                                                                                                                |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm.cmd run check:fast`                                 | types, lint, format and a secret scan of every commit                                                                                                                                                                       |
| `npm.cmd run check:task`                                 | tests with at least 80% line coverage, and the audits of npm and Python packages                                                                                                                                            |
| `npm.cmd run check:full`                                 | both of the above, the web tests and the evaluation tests                                                                                                                                                                   |
| `npm.cmd test`                                           | tests of the services and packages only                                                                                                                                                                                     |
| `npm.cmd run web:test`                                   | tests of the web page only                                                                                                                                                                                                  |
| `npm.cmd run build:static --prefix apps/web`             | builds the demo page from files only, without the services, into `apps/web/dist/static`                                                                                                                                     |
| `npm.cmd run python:test`                                | tests of the gateway, agent and MCP server                                                                                                                                                                                  |
| `npm.cmd run format`                                     | formats the code                                                                                                                                                                                                            |
| `npm.cmd run test:e2e`                                   | one booking on the running services                                                                                                                                                                                         |
| `npm.cmd run test:story`                                 | the family story on the running services; `test:story:decline` is the one where people say no                                                                                                                               |
| `npm.cmd run eval:real`                                  | measures the three agents on the running services, 20 runs; start the services with `SVAGRANT_RATE_LIMITS` set to `off`, and let nothing else use the databases meanwhile                                                   |
| `npm.cmd run eval:llm -- --provider nvidia --model <id>` | measures the agent with a real language model, 20 ordinary and 20 tricked bookings in about 30 minutes; needs the provider's key in `.env`, sends it no personal details, and uses the running services as `eval:real` does |
| `npm.cmd run test:crash -- --database <container>`       | kills services, the agent and the database in the middle of a booking, eight cases in about 10 minutes; it starts its own services, so stop `dev:up` first; `docker ps` shows the name of the database container            |
| `npm.cmd run test:infra`                                 | checks that each service reaches only its own database; set `SVAGRANT_ENV_FILE` to `.scratch/dev/dev.env` first                                                                                                             |

A failing command stops the check. Coverage and audit files go to `.scratch`. Known false positives of the secret scan go in `.gitleaksignore` by fingerprint. The rules behind the checks are in [CONSTRAINTS.md](CONSTRAINTS.md).

To run part of the Python tests, give pytest a new, empty `--basetemp` folder each time:

```powershell
.venv\Scripts\python.exe -m pytest -c python/gateway/pyproject.toml python/gateway/tests/test_policy.py --basetemp .scratch/pytest-runs/manual-1
```

## When something goes wrong

| What you see                                           | What to do                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `gateway did not become healthy`                       | Repeat the last line of step 2, and step 5. Check that port 3000 is free.             |
| Another service `did not become healthy`               | Check that its port is free and that the database runs: `docker ps`.                  |
| `Dev setup failed (existing dev.env requires --force)` | You already have settings. Keep them and go on with step 4.                           |
| `Development seed failed`                              | Check that the database runs and that step 5 created the tables.                      |
| The database refuses the password                      | The settings are newer than the database. See "Start from nothing" below.             |
| Docker says that port 5432 is in use                   | Another PostgreSQL is running. Stop it.                                               |
| The page says that there were too many tries           | Sign-in allows 10 tries a minute, and an address can make 10 practice copies an hour. |

### Start from nothing

This deletes the local database with everything in it, and your settings and keys. Afterwards, go on with step 3.

```powershell
docker compose -f infra/docker-compose.yml --env-file .scratch/dev/dev.env down --volumes
Remove-Item -Recurse .scratch\dev
```

The passwords in `.scratch/dev/` and in the container are for local development only.
