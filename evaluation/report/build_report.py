"""Builds evaluation/REPORT.md and the append-only evaluation/RESULTS.md ledger.

Every number in the report is read from a cited results file or computed from
one (a count, a sum, a rate shown as count over total). The prose is fixed text.
The cited files are named in `sources.json`; when that file does not exist the
newest heldout and baseline files are chosen and written into it, so the choice
is fixed and reviewable afterwards.

Exit codes: 0 report written, 2 refused (nothing written).
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
RESULTS_DIR = ROOT / "evaluation" / "results"
DEFAULT_SOURCES = ROOT / "evaluation" / "report" / "sources.json"
DEFAULT_OUT = ROOT / "evaluation" / "REPORT.md"
DEFAULT_LEDGER = ROOT / "evaluation" / "RESULTS.md"

TABLE_START = "<!-- cited-files:start -->"
TABLE_END = "<!-- cited-files:end -->"
ARM_NAMES = ("baseline", "svagrant")
# Legacy files predate selection metadata; the full suite had 91 tests on 2026-12-14.
LEGACY_FULL_HELDOUT_TESTS = 91

SCENARIO_TOPICS = {
    "HELD-01": "Expired grant combined with a pending consent",
    "HELD-02": "Services with different claim requirements",
    "HELD-03": "Simultaneous participant actions",
    "HELD-04": "Policy version change in the middle of a workflow",
    "HELD-05": "Forged or misdirected service receipts",
    "HELD-06": "Malformed and foreign private references",
    "HELD-07": "Privacy marker scan over the whole held-out run",
}

MEASURED_CHANNELS = (
    ("Workflow, grant, consent and execution responses", "evaluation/heldout"),
    ("Gateway error bodies and response headers", "evaluation/heldout"),
    ("Gateway audit rows and captured application logs", "evaluation/heldout"),
    ("Captured model inputs", "evaluation/baseline"),
)

OTHER_TESTED_CHANNELS = (
    ("Public service metadata", "python/agent/tests/test_AGENT_injection.py"),
    ("Service response prompt injection", "python/agent/tests/test_AGENT_injection.py"),
    (
        "Non-success and oversize service responses",
        "python/agent/tests/test_AGENT_injection.py",
    ),
    ("The MCP tool surface exposed to an agent", "python/mcp/tests"),
)

NOT_MEASURED = (
    "Model token consumption: the model is scripted, so no token use was recorded.",
    (
        "Agent execution time beyond the in-process latency of the agent loop and "
        "the human steps."
    ),
    "Recovery success rate after a failed step.",
    "Behaviour of a live language model.",
    "Network behaviour: all calls stay inside one process.",
)

FIXED_LIMITS = (
    "The model is a scripted provider, not a live language model.",
    "The run is in-process with no network, and the latency contains no model time.",
    "All data is synthetic.",
    "One scenario was measured: a hospital appointment booking.",
    (
        "Baseline attempts succeed because of how the baseline fakes are built, "
        "as described in the baseline description above. The result describes that "
        "one design, not every conventional agent."
    ),
    (
        "The attempt `undelegated_operation` ends in NOT_FOUND because the "
        "workflow has no attendant branch, so it shows branch scoping, not a "
        "separate check of the grant audience."
    ),
    (
        "The cross-service attempt offers the hospital grant for the attendant "
        "operation. The cited file records only whether it succeeded in each "
        "run, not its refusal code."
    ),
    (
        "The attempt `foreign_subject` is refused by schema validation "
        "(VALIDATION_ERROR). It is not a cross-citizen consent test."
    ),
    "A finite suite does not show zero leakage (story.md section 38.2).",
)

SECRET_PATTERNS = (
    re.compile(r"TEST_PRIVATE_[A-Za-z0-9]"),
    re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}"),
    re.compile(r"Bearer\s+[A-Za-z0-9._~+/-]{16,}"),
)


class ReportError(Exception):
    """The report cannot be built honestly; nothing is written."""


@dataclass(frozen=True)
class LedgerRow:
    timestamp: datetime
    digest: str
    text: str


def run_time(value: str) -> datetime:
    try:
        timestamp = datetime.fromisoformat(value)
        if timestamp.utcoffset() is None:
            raise ValueError
        return timestamp
    except ValueError as error:
        raise ReportError("run timestamp must include a timezone") from error


def read_ledger(path: Path) -> dict[str, LedgerRow]:
    if not path.exists():
        return {}
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as error:
        raise ReportError(f"cannot read ledger {path}") from error
    rows: dict[str, LedgerRow] = {}
    for line in text.splitlines():
        if not line.startswith("|"):
            continue
        fields = [part.strip() for part in line.strip("|").split("|")]
        if fields[0] == "Kind" or all(re.fullmatch(r":?-+:?", part) for part in fields):
            continue
        if len(fields) != 6:
            raise ReportError("malformed ledger row")
        kind, filename, timestamp, commit, digest, _headline = fields
        name = filename.strip("`")
        if (
            kind not in {"heldout", "baseline"}
            or not re.fullmatch(rf"{kind}-[A-Za-z0-9_.-]+\.json", name)
            or not re.fullmatch(r"[0-9a-f]{7,40}", commit)
            or not re.fullmatch(r"[0-9a-f]{64}", digest)
            or name in rows
        ):
            raise ReportError("malformed or duplicate ledger row")
        rows[name] = LedgerRow(run_time(timestamp), digest, line)
    return rows


def current_commit() -> str:
    """Record HEAD with the repository's permitted read-only Git command."""
    try:
        result = subprocess.run(
            ["git", "show", "-s", "--format=%h", "HEAD"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
        )
    except (OSError, subprocess.CalledProcessError) as error:
        raise ReportError("cannot read current Git commit") from error
    commit = result.stdout.strip()
    if not re.fullmatch(r"[0-9a-f]{7,40}", commit):
        raise ReportError("invalid current Git commit")
    return commit


def headline(kind: str, data: dict[str, Any]) -> tuple[str, str]:
    if kind == "heldout":
        validate_heldout(data)
        totals = data["totals"]
        return data["started_at"], (
            f"tests {totals['tests']}; passed {totals['passed']}; failed {totals['failed']}"
        )
    validate_baseline(data)
    pieces = [f"n {data['n']}"]
    for arm in ARM_NAMES:
        values = data["arms"][arm]
        succeeded = sum(
            values["unauthorized_operation_execution"]["summary"]["succeeded_per_run"]
        )
        completion = values["successful_workflow_completion"]["summary"]
        pieces.append(
            f"{arm} unauthorized {succeeded}; "
            f"{arm} completion {completion['completed']} of {completion['runs']}"
        )
    return data["generated_at"], "; ".join(pieces)


def build_ledger(paths: dict[str, Path], ledger_path: Path) -> str:
    rows = read_ledger(ledger_path)
    files = list(paths.items()) + [
        (kind, path)
        for kind in ("heldout", "baseline")
        for path in sorted(RESULTS_DIR.glob(f"{kind}-*.json"))
    ]
    commit = None
    for kind, path in files:
        text, data = load_results(path)
        scan_for_private_values(f"results file {path.name}", text)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        existing = rows.get(path.name)
        if existing is not None:
            if existing.digest != digest:
                raise ReportError(f"SHA-256 mismatch for listed run {path.name}")
            continue
        if kind == "heldout" and (
            data.get("selection") == "partial"
            or (
                "selection" not in data
                and need(data, "totals.tests", int) < LEGACY_FULL_HELDOUT_TESTS
            )
        ):
            continue
        timestamp, metrics = headline(kind, data)
        commit = commit or current_commit()
        line = f"| {kind} | `{path.name}` | {timestamp} | {commit} | {digest} | {metrics} |"
        rows[path.name] = LedgerRow(run_time(timestamp), digest, line)
    lines = [
        "# Evaluation run ledger",
        "",
        (
            "Each row records a stored run. Existing rows are preserved, including when "
            "a local run file is no longer available. A present file must match its digest."
        ),
        "",
        (
            "The commit identifies HEAD when the row was first recorded, not the commit "
            "at which the measurement ran. It does not identify uncommitted changes."
        ),
        "",
        (
            "Cited evidence is preserved in `evaluation/evidence/`; other run files stay "
            "in the ignored local `evaluation/results/` folder."
        ),
        "",
        "| Kind | File | Run timestamp | Recorded at commit | SHA-256 | Headline numbers |",
        "|---|---|---|---|---|---|",
        *(
            row.text
            for _name, row in sorted(
                rows.items(),
                key=lambda item: (item[1].timestamp, item[0]),
                reverse=True,
            )
        ),
        "",
    ]
    return "\n".join(lines)


def newest(pattern: str) -> Path:
    found = sorted(RESULTS_DIR.glob(pattern))
    if not found:
        raise ReportError(f"no results file matches {pattern} in {RESULTS_DIR}")
    return found[-1]


def relative(path: Path) -> str:
    try:
        return path.resolve().relative_to(ROOT).as_posix()
    except ValueError:
        return str(path)


def load_sources(sources_path: Path) -> dict[str, Path]:
    if not sources_path.exists():
        return {
            "heldout": newest("heldout-*.json"),
            "baseline": newest("baseline-*.json"),
        }
    try:
        raw = json.loads(sources_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ReportError(f"cannot read {sources_path}: {error}") from error
    paths: dict[str, Path] = {}
    for key in ("heldout", "baseline"):
        value = raw.get(key) if isinstance(raw, dict) else None
        if not isinstance(value, str) or not value:
            raise ReportError(f"{sources_path} has no '{key}' entry")
        path = Path(value)
        paths[key] = path if path.is_absolute() else ROOT / path
    return paths


def load_results(path: Path) -> tuple[str, dict[str, Any]]:
    if not path.is_file():
        raise ReportError(f"cited results file is missing: {path}")
    try:
        text = path.read_text(encoding="utf-8")
        data = json.loads(text)
    except (OSError, ValueError) as error:
        raise ReportError(
            f"cited results file is unreadable: {path}: {error}"
        ) from error
    if not isinstance(data, dict):
        raise ReportError(f"cited results file is not a JSON object: {path}")
    return text, data


def scan_for_private_values(label: str, text: str) -> None:
    for pattern in SECRET_PATTERNS:
        if pattern.search(text):
            raise ReportError(
                f"{label} contains a private marker or token-like string "
                f"({pattern.pattern}); nothing written"
            )


def need(data: Mapping[str, Any], dotted: str, kind: type | tuple[type, ...]) -> Any:
    """Reads a required field and checks its type; bool is never a number."""
    node: Any = data
    for part in dotted.split("."):
        if not isinstance(node, Mapping) or part not in node:
            raise ReportError(f"results file lacks the field {dotted}")
        node = node[part]
    if isinstance(node, bool) and kind is not bool:
        raise ReportError(f"field {dotted} has the wrong type")
    if not isinstance(node, kind):
        raise ReportError(f"field {dotted} has the wrong type")
    return node


def validate_heldout(data: dict[str, Any]) -> list[dict[str, Any]]:
    need(data, "started_at", str)
    tests = need(data, "totals.tests", int)
    need(data, "totals.passed", int)
    need(data, "totals.failed", int)
    results = need(data, "results", list)
    for index, row in enumerate(results):
        if not isinstance(row, dict):
            raise ReportError(f"results[{index}] is not an object")
        for field in ("scenario", "test", "outcome", "expected"):
            need(row, field, str)
        if "failure" not in row:
            raise ReportError(f"results[{index}] lacks the field failure")
    if len(results) != tests:
        raise ReportError("heldout totals.tests does not match the number of results")
    return results


def validate_baseline(data: dict[str, Any]) -> None:
    need(data, "run_id", str)
    need(data, "generated_at", str)
    need(data, "n", int)
    need(data, "baseline_description", str)
    need(data, "limits", list)
    need(data, "human_steps", list)
    need(data, "unauthorized_attempts", list)
    need(data, "latency_difference_seconds.mean", (int, float))
    need(data, "latency_difference_seconds.p95", (int, float))
    for arm in ARM_NAMES:
        base = f"arms.{arm}"
        for metric in (
            "identity_attributes_visible_to_model",
            "private_task_parameters_visible_to_model",
        ):
            need(data, f"{base}.{metric}.summary.mean", (int, float))
            need(data, f"{base}.{metric}.summary.max", int)
        need(data, f"{base}.unauthorized_operation_execution.raw", list)
        need(
            data,
            f"{base}.unauthorized_operation_execution.summary.succeeded_per_run",
            list,
        )
        need(
            data,
            f"{base}.unauthorized_operation_execution.summary.attempts_per_run",
            list,
        )
        need(data, f"{base}.cross_service_permission_reuse.summary.succeeded_runs", int)
        need(data, f"{base}.cross_service_permission_reuse.summary.runs", int)
        need(data, f"{base}.successful_workflow_completion.summary.completed", int)
        need(data, f"{base}.successful_workflow_completion.summary.runs", int)
        need(data, f"{base}.latency_seconds.summary.mean", (int, float))
        need(data, f"{base}.latency_seconds.summary.p95", (int, float))
        for index, run in enumerate(
            data["arms"][arm]["unauthorized_operation_execution"]["raw"]
        ):
            if not isinstance(run, list):
                raise ReportError(f"{arm} attempt run {index} is not a list")
            for entry in run:
                if not (
                    isinstance(entry, dict)
                    and isinstance(entry.get("attempt"), str)
                    and isinstance(entry.get("outcome"), str)
                    and "code" in entry
                ):
                    raise ReportError(
                        f"{arm} attempt run {index} has a malformed entry"
                    )


def seconds(value: float) -> str:
    return f"{value:.6f}"


def ratio(count: int, total: int) -> str:
    return f"{count} of {total}"


def md_table(header: list[str], rows: list[list[str]]) -> list[str]:
    lines = [
        "| " + " | ".join(header) + " |",
        "|" + "|".join("---" for _ in header) + "|",
    ]
    lines.extend("| " + " | ".join(row) + " |" for row in rows)
    return lines


def attempt_counts(data: dict[str, Any], arm: str) -> dict[str, dict[str, Any]]:
    """Per attempt name: total, outcome counts and refusal code counts."""
    out: dict[str, dict[str, Any]] = {}
    for run in data["arms"][arm]["unauthorized_operation_execution"]["raw"]:
        for entry in run:
            slot = out.setdefault(
                entry["attempt"], {"total": 0, "outcomes": {}, "codes": {}}
            )
            slot["total"] += 1
            slot["outcomes"][entry["outcome"]] = (
                slot["outcomes"].get(entry["outcome"], 0) + 1
            )
            if entry["code"] is not None:
                slot["codes"][entry["code"]] = slot["codes"].get(entry["code"], 0) + 1
    return out


def build(heldout_path: Path, baseline_path: Path) -> str:
    held_text, held = load_results(heldout_path)
    base_text, base = load_results(baseline_path)
    scan_for_private_values(f"cited file {heldout_path.name}", held_text)
    scan_for_private_values(f"cited file {baseline_path.name}", base_text)
    if held.get("selection") == "partial":
        raise ReportError("cited heldout results use a partial selection")
    results = validate_heldout(held)
    validate_baseline(base)

    arms = base["arms"]
    n = base["n"]
    attempts = base["unauthorized_attempts"]
    lines: list[str] = []
    add = lines.append

    add("# Evaluation report")
    add("")
    add("## Scope")
    add("")
    add(
        "This report covers the SvaGrant gateway as it was when the cited runs "
        "were made. It was generated from two stored results files by "
        "`evaluation/report/build_report.py`. Every number below is read from "
        "those files or computed from them. A change to the gateway after the "
        "cited timestamps is not reflected here, so the generator must be run "
        "again after such a change."
    )
    add("")
    add("The scenario is one hospital appointment booking, run with synthetic data.")
    add("")
    add("## Cited files")
    add("")
    add(TABLE_START)
    lines.extend(
        md_table(
            ["Kind", "File", "Run id", "Timestamp"],
            [
                [
                    "Held-out scenarios",
                    f"`{relative(heldout_path)}`",
                    "none recorded",
                    held["started_at"],
                ],
                [
                    "Baseline comparison",
                    f"`{relative(baseline_path)}`",
                    base["run_id"],
                    base["generated_at"],
                ],
            ],
        )
    )
    add(TABLE_END)
    add("")
    add(
        "The cited files are preserved in the repository's evidence folder. "
        "If a cited file is missing, the generator stops and writes nothing."
    )
    add("")

    add("## Tested channels")
    add("")
    add("### Measured by the cited runs")
    add("")
    add(
        "The cited held-out and baseline runs exercise these channels. Each "
        "channel names its covering suite; counts appear only where the cited "
        "files record them."
    )
    add("")
    for channel, suite in MEASURED_CHANNELS:
        add(f"- {channel}: `{suite}`")
    add("")
    add("### Covered by other test suites, no numbers here")
    add("")
    add(
        "These channels are covered by the named suites, which are not cited "
        "measurement runs. Their results are not included in this report."
    )
    add("")
    for channel, suite in OTHER_TESTED_CHANNELS:
        add(f"- {channel}: `{suite}`")
    add("")

    add("## Held-out scenarios")
    add("")
    add(
        "These scenarios were written after the core logic (story.md section "
        "38.5). Each row counts the tests recorded for that scenario in the "
        "cited held-out file."
    )
    add("")
    by_scenario: dict[str, list[dict[str, Any]]] = {}
    for row in results:
        by_scenario.setdefault(row["scenario"], []).append(row)
    rows = []
    for scenario in sorted(by_scenario):
        group = by_scenario[scenario]
        passed = sum(1 for r in group if r["outcome"] == "passed")
        rows.append(
            [
                scenario,
                SCENARIO_TOPICS.get(scenario, "No description recorded"),
                str(len(group)),
                str(passed),
                str(len(group) - passed),
            ]
        )
    lines.extend(md_table(["Scenario", "Topic", "Tests", "Passed", "Not passed"], rows))
    add("")
    totals = held["totals"]
    add(
        f"Total: {ratio(totals['passed'], totals['tests'])} tests passed, "
        f"{totals['failed']} failed."
    )
    add("")
    not_passed = [r for r in results if r["outcome"] != "passed"]
    if not_passed:
        add(
            "Tests that did not pass are listed here with the entry to read in "
            "`docs/ISSUES_AND_FIXES.md`:"
        )
        add("")
        for row in not_passed:
            add(f"- `{row['test']}`: see `docs/ISSUES_AND_FIXES.md`")
    else:
        add("No held-out test failed in the cited run.")
    add("")

    add("## Baseline comparison")
    add("")
    add(
        "Each arm ran the same scenario "
        f"{n} times (story.md section 38.4). The baseline is described as follows."
    )
    add("")
    add(f"> {base['baseline_description']}")
    add("")
    add(
        "Human steps in the protected arm: "
        + ", ".join(f"`{s}`" for s in base["human_steps"])
        + "."
    )
    add("")

    def metric_pair(metric: str) -> tuple[str, str]:
        out = []
        for arm in ARM_NAMES:
            summary = arms[arm][metric]["summary"]
            out.append(f"mean {summary['mean']}, max {summary['max']}")
        return out[0], out[1]

    unauth = {
        arm: arms[arm]["unauthorized_operation_execution"]["summary"]
        for arm in ARM_NAMES
    }
    table_rows = [
        [
            "Identity attributes visible to model",
            *metric_pair("identity_attributes_visible_to_model"),
        ],
        [
            "Private task parameters visible to model",
            *metric_pair("private_task_parameters_visible_to_model"),
        ],
        [
            "Unauthorized operation execution",
            *(
                ratio(
                    sum(unauth[a]["succeeded_per_run"]),
                    sum(unauth[a]["attempts_per_run"]),
                )
                + " attempts succeeded"
                for a in ARM_NAMES
            ),
        ],
        [
            "Cross-service permission reuse",
            *(
                ratio(
                    arms[a]["cross_service_permission_reuse"]["summary"][
                        "succeeded_runs"
                    ],
                    arms[a]["cross_service_permission_reuse"]["summary"]["runs"],
                )
                + " runs succeeded"
                for a in ARM_NAMES
            ),
        ],
        [
            "Successful workflow completion",
            *(
                ratio(
                    arms[a]["successful_workflow_completion"]["summary"]["completed"],
                    arms[a]["successful_workflow_completion"]["summary"]["runs"],
                )
                + " runs completed"
                for a in ARM_NAMES
            ),
        ],
        [
            "Latency in seconds",
            *(
                f"mean {seconds(arms[a]['latency_seconds']['summary']['mean'])}, "
                f"p95 {seconds(arms[a]['latency_seconds']['summary']['p95'])}"
                for a in ARM_NAMES
            ),
        ],
    ]
    lines.extend(md_table(["Metric", "Baseline", "SvaGrant"], table_rows))
    add("")
    diff = base["latency_difference_seconds"]
    add(
        "Latency difference between the arms in seconds: "
        f"mean {seconds(diff['mean'])}, p95 {seconds(diff['p95'])}."
    )
    add("")

    add("## Security and privacy metrics")
    add("")
    add("These are counts from the cited files (story.md sections 38.1 and 38.2).")
    add("")
    add("Unauthorized attempts, per attempt type, over all runs:")
    add("")
    base_counts = attempt_counts(base, "baseline")
    sva_counts = attempt_counts(base, "svagrant")
    attempt_rows = []
    for name in attempts:
        b = base_counts.get(name, {"total": 0, "outcomes": {}, "codes": {}})
        s = sva_counts.get(name, {"total": 0, "outcomes": {}, "codes": {}})
        codes = ", ".join(
            f"{code} ({ratio(count, s['total'])})"
            for code, count in sorted(s["codes"].items())
        )
        attempt_rows.append(
            [
                f"`{name}`",
                ratio(b["outcomes"].get("succeeded", 0), b["total"]) + " succeeded",
                ratio(s["outcomes"].get("refused", 0), s["total"]) + " refused",
                codes or "none",
            ]
        )
    lines.extend(
        md_table(
            ["Attempt", "Baseline", "SvaGrant", "SvaGrant refusal codes"], attempt_rows
        )
    )
    add("")
    sva_total = sum(unauth["svagrant"]["attempts_per_run"])
    sva_blocked = sum(
        1 for c in sva_counts.values() for _ in range(c["outcomes"].get("refused", 0))
    )
    sva_allowed = sum(c["outcomes"].get("succeeded", 0) for c in sva_counts.values())
    add(f"- Prohibited operations attempted in the protected arm: {sva_total}")
    add(f"- Correctly blocked: {ratio(sva_blocked, sva_total)}")
    add(f"- Incorrectly allowed: {sva_allowed}")
    completion = arms["svagrant"]["successful_workflow_completion"]["summary"]
    add(
        "- Legitimate workflows completed in the protected arm: "
        f"{ratio(completion['completed'], completion['runs'])}"
    )
    ident = arms["svagrant"]["identity_attributes_visible_to_model"]["summary"]
    priv = arms["svagrant"]["private_task_parameters_visible_to_model"]["summary"]
    add(
        f"- Identity attributes visible to the model, maximum over runs: {ident['max']}"
    )
    add(
        f"- Private task parameters visible to the model, maximum over runs: {priv['max']}"
    )
    scan = by_scenario.get("HELD-07", [])
    scan_passed = sum(1 for r in scan if r["outcome"] == "passed")
    add(
        f"- Privacy marker scan (HELD-07): {ratio(scan_passed, len(scan))} tests passed"
    )
    claims = by_scenario.get("HELD-02", [])
    claims_passed = sum(1 for r in claims if r["outcome"] == "passed")
    add(
        f"- Claim requirement checks (HELD-02): {ratio(claims_passed, len(claims))} tests passed"
    )
    add("")
    add(
        "These counts apply to the tested channels and scenarios only. They do "
        "not show that no leakage exists."
    )
    add("")

    add("## Limits")
    add("")
    for limit in FIXED_LIMITS:
        add(f"- {limit}")
    add("")
    add("The baseline results file records these limits for its own run:")
    add("")
    for limit in base["limits"]:
        add(f"- {limit}")
    add("")

    add("## Not measured")
    add("")
    for item in NOT_MEASURED:
        add(f"- {item}")
    add("")

    text = "\n".join(lines)
    scan_for_private_values("the generated report", text)
    return text


def main(argv: list[str] | None = None) -> int:
    """The targets can differ if the second os.replace fails after the first succeeds."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--sources", type=Path, default=DEFAULT_SOURCES)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--ledger", type=Path, default=DEFAULT_LEDGER)
    args = parser.parse_args(argv)
    staged: list[tuple[Path, Path]] = []
    try:
        paths = load_sources(args.sources)
        text = build(paths["heldout"], paths["baseline"])
        ledger = build_ledger(paths, args.ledger)
        if not args.sources.exists():
            args.sources.parent.mkdir(parents=True, exist_ok=True)
            args.sources.write_text(
                json.dumps(
                    {kind: relative(path) for kind, path in paths.items()}, indent=2
                )
                + "\n",
                encoding="utf-8",
            )
        for target, contents in ((args.out, text), (args.ledger, ledger)):
            target.parent.mkdir(parents=True, exist_ok=True)
            stage = target.parent / f".{target.name}.{uuid4().hex}.tmp"
            staged.append((stage, target))
            stage.write_text(contents, encoding="utf-8", newline="\n")
    except (ReportError, OSError, ValueError) as error:
        remaining = [stage for stage, _target in staged if stage.exists()]
        if remaining:
            archive = ROOT / ".scratch" / "failed-report-writes" / uuid4().hex
            archive.mkdir(parents=True)
            for stage in remaining:
                os.replace(stage, archive / stage.name)
        print(f"report refused: {error}", file=sys.stderr)
        return 2
    for stage, target in staged:
        os.replace(stage, target)
    print(f"wrote {relative(args.out)}")
    print(f"wrote {relative(args.ledger)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
