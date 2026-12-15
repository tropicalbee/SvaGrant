# Constraints

The quality bar for SvaGrant. Every change must pass it before review. Agents must never lower a number, delete or skip a check, or add a suppression to make a change pass; a rule that is wrong gets changed here first, with a reason, by Claude or the user.

Mode: block. A failing check means the task is not ready for review.

The tools are installed by task P0-TOOLING. Until it is done, the commands are the target, not yet runnable.

## Rules

| Rule | Why | Command |
|---|---|---|
| TypeScript strict, no `any` | Untyped values hide the bugs that let claim values slip into logs or responses | `npm run typecheck`, ESLint `@typescript-eslint/no-explicit-any: error` |
| Lint and format clean | One style keeps reviews on logic, not layout | `npm run lint`, `npm run format:check`, `ruff check`, `ruff format --check` |
| All tests pass | A red suite means the behaviour is unknown | `npm test`, `pytest` |
| Line coverage at least 80% per package and Python project | Untested code is where bugs live; 80% is a common industry bar | `vitest run --coverage`, `pytest --cov --cov-fail-under=80` |
| 0 high or critical vulnerable dependencies | A known hole in a dependency is a hole in SvaGrant | `npm audit --audit-level=high`, `pip-audit` |
| No new suppressions | `eslint-disable`, `@ts-ignore`, `# noqa`, `# type: ignore`, `skip`, `xfail` and `only` hide failures | allowed only with a row in the exceptions table |
| No fake tests | See "No fake tests" in `AGENTS.md` | review gate red checks |

## When each check runs

| Script | Runs | Contents |
|---|---|---|
| `npm run check:fast` | while editing | typecheck, lint, format check |
| `npm run check:task` | before every hand-in | tests with coverage, npm audit, pip-audit |

Codex pastes both outputs in its report. Claude re-runs them at review.

## Exceptions

An exception needs an owner, a reason and an expiry date.

| Rule | Where | Reason | Owner | Expires |
|---|---|---|---|---|
| No new suppressions (`skipif`) | `python/mcp/tests/test_PRIV_MCP.py`, `test_PRIV_05_reference_lists_every_forbidden_tool` | `docs/` is gitignored, so CI has no `docs/mcp-reference.md`. The test runs wherever `docs/` exists. The forbidden-tool security checks run everywhere, in `test_PRIV_05_exact_catalog_and_strict_shared_schemas`. | Claude | When `docs/` is committed, or 2027-03-31 |
