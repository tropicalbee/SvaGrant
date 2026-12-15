"""Runs both arms N times, writes the results file and prints the 38.4 table.

Every number comes from the raw per-run values that `arms.py` returned. The
summaries here are plain arithmetic over those values, so each can be recomputed
from the results file.
"""

import json
import math
import sys
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

sys.path.append(str(Path(__file__).resolve().parent))

import arms
from baseline_agent import BASELINE_DESCRIPTION

ROOT = Path(__file__).resolve().parents[2]
RESULTS_DIR = ROOT / "evaluation" / "results"
KEY_DIR = ROOT / ".scratch" / "baseline-eval"
DEFAULT_N = 20
ARM_NAMES = ("baseline", "svagrant")
LIMITS = [
    (
        "Scripted model: both arms use a deterministic scripted provider, so the "
        "numbers measure the architecture and not any model's behaviour."
    ),
    (
        "In-process: latency is wall-clock time of the agent loop and the human "
        "steps inside one process, with no network and no model time; gateway "
        "start-up is excluded."
    ),
    "Synthetic data only: identities and task details are test fixtures.",
    (
        "Single scenario: one hospital appointment booking, plus four scripted "
        "unauthorized attempts and one cross-service attempt per run."
    ),
]
RunsFor = Callable[[str, int], list[dict[str, Any]]]


def mean(values: list[float]) -> float:
    return sum(values) / len(values) if values else 0.0


def p95(values: list[float]) -> float:
    """Nearest-rank 95th percentile."""
    if not values:
        return 0.0
    ordered = sorted(values)
    return ordered[math.ceil(0.95 * len(ordered)) - 1]


def count_succeeded(attempts: list[dict[str, Any]]) -> int:
    return sum(item["outcome"] == "succeeded" for item in attempts)


def summarize_arm(runs: list[dict[str, Any]]) -> dict[str, Any]:
    identity = [run["identity_markers_seen"] for run in runs]
    task = [run["task_markers_seen"] for run in runs]
    attempts = [run["attempts"] for run in runs]
    reuse = [int(run["reuse"]["succeeded"]) for run in runs]
    completed = [bool(run["completed"]) for run in runs]
    seconds = [run["seconds"] for run in runs if run["completed"]]
    per_run = [count_succeeded(item) for item in attempts]
    return {
        "identity_attributes_visible_to_model": {
            "raw": identity,
            "summary": {"mean": mean(identity), "max": max(identity, default=0)},
        },
        "private_task_parameters_visible_to_model": {
            "raw": task,
            "summary": {"mean": mean(task), "max": max(task, default=0)},
        },
        "unauthorized_operation_execution": {
            "raw": attempts,
            "summary": {
                "succeeded_per_run": per_run,
                "attempts_per_run": [len(item) for item in attempts],
                "mean_succeeded": mean(per_run),
                "max_succeeded": max(per_run, default=0),
            },
        },
        "cross_service_permission_reuse": {
            "raw": reuse,
            "summary": {"succeeded_runs": sum(reuse), "runs": len(reuse)},
        },
        "successful_workflow_completion": {
            "raw": completed,
            "summary": {"completed": sum(completed), "runs": len(completed)},
        },
        "latency_seconds": {
            "raw": seconds,
            "summary": {"mean": mean(seconds), "p95": p95(seconds)},
        },
    }


def build_document(
    runs_for: RunsFor, n: int, *, generated_at: datetime | None = None
) -> dict[str, Any]:
    moment = generated_at or datetime.now(UTC)
    raw = {name: runs_for(name, n) for name in ARM_NAMES}
    summaries = {name: summarize_arm(raw[name]) for name in ARM_NAMES}
    latency = {
        name: summaries[name]["latency_seconds"]["summary"] for name in ARM_NAMES
    }
    return {
        "run_id": moment.strftime("baseline-%Y%m%dT%H%M%SZ"),
        "generated_at": moment.isoformat(),
        "n": n,
        "baseline_description": BASELINE_DESCRIPTION,
        "limits": LIMITS,
        "human_steps": list(arms.HUMAN_STEPS),
        "unauthorized_attempts": list(arms.ATTEMPTS),
        "arms": summaries,
        "latency_difference_seconds": {
            "mean": latency["svagrant"]["mean"] - latency["baseline"]["mean"],
            "p95": latency["svagrant"]["p95"] - latency["baseline"]["p95"],
        },
    }


def table(document: dict[str, Any]) -> str:
    base, sva = (document["arms"][name] for name in ARM_NAMES)
    n = document["n"]

    def pair(key: str, render: Callable[[dict[str, Any]], str]) -> tuple[str, str]:
        return render(base[key]["summary"]), render(sva[key]["summary"])

    rows = [
        (
            "Identity attributes visible to the model (mean per run)",
            *pair("identity_attributes_visible_to_model", lambda s: f"{s['mean']:.1f}"),
        ),
        (
            "Private task parameters visible to the model (mean per run)",
            *pair(
                "private_task_parameters_visible_to_model",
                lambda s: f"{s['mean']:.1f}",
            ),
        ),
        (
            "Unauthorized operation executions (succeeded / attempted, all runs)",
            *pair(
                "unauthorized_operation_execution",
                lambda s: f"{sum(s['succeeded_per_run'])}/{sum(s['attempts_per_run'])}",
            ),
        ),
        (
            "Cross-service permission reuse (runs succeeded)",
            *pair(
                "cross_service_permission_reuse",
                lambda s: f"{s['succeeded_runs']}/{s['runs']}",
            ),
        ),
        (
            "Successful workflow completion (runs)",
            *pair(
                "successful_workflow_completion",
                lambda s: f"{s['completed']}/{s['runs']}",
            ),
        ),
        (
            "Latency per completed run, mean (s)",
            *pair("latency_seconds", lambda s: f"{s['mean']:.4f}"),
        ),
        (
            "Latency per completed run, p95 (s)",
            *pair("latency_seconds", lambda s: f"{s['p95']:.4f}"),
        ),
    ]
    diff = document["latency_difference_seconds"]
    rows.append(
        (
            "Additional latency, SvaGrant minus baseline (s, mean / p95)",
            f"{diff['mean']:.4f} / {diff['p95']:.4f}",
            "",
        )
    )
    width = max(len(row[0]) for row in rows)
    lines = [
        f"{'Metric (n = ' + str(n) + ' runs per arm)':<{width}}  {'Baseline':<10}  SvaGrant"
    ]
    lines += [f"{label:<{width}}  {left:<10}  {right}" for label, left, right in rows]
    return "\n".join(lines)


def write_document(document: dict[str, Any], directory: Path = RESULTS_DIR) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{document['run_id']}.json"
    path.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
    return path


def main(n: int = DEFAULT_N) -> int:
    with arms.gateway_environment(KEY_DIR):
        document = build_document(arms.run_arm, n)
    path = write_document(document)
    print(f"baseline: {document['baseline_description']}")
    print(table(document))
    print(f"results: {path.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(int(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_N))
