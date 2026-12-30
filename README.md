# SvaGrant

[![Checks](https://github.com/tropicalbee/SvaGrant/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/tropicalbee/SvaGrant/actions/workflows/ci.yml)

An AI agent can book your hospital visit, but at some point the hospital asks who you are. SvaGrant is a gateway that lets the agent finish the job while your identity details go straight from your wallet to the hospital. The agent never receives them.

![The SvaGrant home page: "Agents act. You keep your identity."](assets/screenshots/home-page.jpg)

SvaGrant is an independent research and engineering prototype. It is not affiliated with, endorsed by, or operated by UIDAI, NIC, any government hospital or the Government of India. Every identity, credential and hospital in it is made up.

**Contents:** [The problem](#the-problem) · [What it does](#what-it-does) · [Quick start](#quick-start) · [How a booking works](#how-a-booking-works) · [Architecture](#architecture) · [Screens](#screens) · [Claude books a visit](#claude-books-a-visit) · [Results](#measured-against-an-ordinary-agent) · [Status](#where-it-stands) · [Documentation](#documentation) · [Development](#development) · [License](#license-and-credit)

## The problem

Ask an ordinary assistant to book a heart check-up and your name, birth date, ID and the reason for the visit can end up in the chat, the AI company's logs, the agent's memory and the hospital's form. The same login also lets the agent do anything you can do.

![What each place ends up holding, with and without SvaGrant](assets/screenshots/problem.jpg)

## What it does

- Your details go from your wallet to the hospital. The agent sees only the state of the task, such as waiting or booked.
- A permission covers one service, one operation and one use, and it ends after 15 minutes. You can take it back until the booking starts.
- The hospital's policy decides which details may be asked for. A request for more is refused.
- A family member can come along. They approve their own details in their own wallet.
- Someone without a digital ID can register at the hospital desk instead.
- The person can look back at what was asked, allowed and checked over the last six months. Behind it is an audit chain in which a changed row can be detected.
- Claude and other MCP clients can connect through a local server with 14 tools.

## Quick start

You need Windows, Git, Node.js 25.9.0, Python 3.13 and Docker Desktop. To look at the landing page, Git and Node.js are enough:

```powershell
git clone https://github.com/tropicalbee/SvaGrant.git
cd SvaGrant
npm.cmd ci --ignore-scripts --prefix apps/web
npm.cmd run dev --prefix apps/web
```

Open <http://localhost:5173>.

To book a visit, the services and a database have to run too. [SETUP.md](SETUP.md) goes through every step, from the clone to the first booking, and lists what to do when a step fails. No API key is needed.

## How a booking works

1. The agent asks for permission. Meera allows one booking, for 15 minutes.
2. She gives the department and the reason to the hospital in a private form. The agent only learns that the form exists.
3. The hospital's policy asks for two details. She allows them, and her wallet sends only those two to the hospital.
4. The hospital checks the credential and sends SvaGrant a signed receipt without her details in it.
5. She confirms the booking. The agent books it, once.

Sharing details never counts as permission to book, and the agent can't approve anything itself.

![Demo Hospital asks for Meera's name and date of birth. Her ID number, address, gender and home state stay with her](assets/screenshots/sharing.jpg)

## Architecture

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

| Part                                                           | Built with                              | Where                        |
| -------------------------------------------------------------- | --------------------------------------- | ---------------------------- |
| Gateway: policies, permissions, consent, receipts, audit chain | Python, FastAPI, SQLAlchemy, PostgreSQL | `python/gateway`             |
| Issuer, wallet sign-in, hospital and attendant services        | TypeScript, Fastify, PostgreSQL         | `services`                   |
| Wallet                                                         | TypeScript, IndexedDB, Web Crypto       | `packages/wallet-core`       |
| Agent and MCP server (14 tools)                                | Python                                  | `python/agent`, `python/mcp` |
| Web page                                                       | React, Vite, Tailwind CSS               | `apps/web`                   |

Credentials are SD-JWT VCs signed with ES256 and bound to a key in the wallet. Each check uses a one-time challenge. Permissions are limited to one service, one operation and one use, and they expire. Each service has a database and login of its own.

## Screens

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

[SETUP.md](SETUP.md#connect-claude) shows how to connect it yourself.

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

- The gateway, services, wallet logic, agent, MCP server and web page are built and covered by automated tests, including the security rules.
- On 28 December 2026 the version of that day ran end to end on one laptop: Meera's booking, Tara's attendant pass, Tara declining, the booking through the web page, one run with a language model and one with Claude over MCP. A search of the language model's transcript found none of Meera's private details. The same search has not been run on the Claude session. Those runs found six bugs, all fixed since. These are single runs on one laptop, not a reliability measurement.
- Since then, new screens for the visit, the wallet, Tara's pass, the hospital desk and the developer page have been built, with a private practice copy for each visitor. On 30 December 2026 they ran against the real services and PostgreSQL on one laptop, clicked through by a script: a booking with a change of day, Tara's pass, a registration at the hospital desk without a digital ID, a cancelled visit and four requests that get refused. The agent was the scripted one, with no language model. These too are single runs.
- It is not hosted anywhere. It runs on your own computer.
- This is a prototype. It has had no outside security review and must not hold real identities.

## Documentation

| Document                                                                                                                                         | What is in it                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| [SETUP.md](SETUP.md)                                                                                                                             | installing, running, checks, Claude, common problems |
| [CONSTRAINTS.md](CONSTRAINTS.md)                                                                                                                 | the quality rules every change has to meet           |
| [evaluation/REPORT.md](evaluation/REPORT.md)                                                                                                     | how the comparison was measured, with all numbers    |
| [Hospital](services/hospital/README.md), [issuer](services/synthetic-issuer/README.md) and [wallet sign-in](services/wallet-auth/README.md)      | routes and settings of the services                  |
| [Wallet](packages/wallet-core/README.md), [verifier](packages/verifier-core/README.md) and [challenge store](packages/challenge-store/README.md) | the shared TypeScript packages                       |
| [Example MCP client](examples/mcp-client/README.md)                                                                                              | a small client that uses SvaGrant without Claude     |

## Development

After the installation in [SETUP.md](SETUP.md):

```powershell
npm.cmd run check:fast
npm.cmd run check:task
```

The first runs types, lint, format and a secret scan. The second runs the tests with at least 80% line coverage, and the package audits. GitHub runs the same checks on every push.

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

To suggest a change, open an issue first, then a pull request that closes it. Never put real personal details in an issue, a test or a picture.

## License and credit

SvaGrant was created by [@tropicalbee](https://github.com/tropicalbee) and is licensed under the [Apache License 2.0](LICENSE). You may use, change and share it. If you share it or something built from it, keep the credit. [NOTICE](NOTICE) says how.
