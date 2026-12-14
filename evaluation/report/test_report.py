"""Tests for the evaluation report generator.

The numbers test derives its allowed values from the cited results files with
its own code. It does not import any value computed by the generator.
"""

import json
import re
import shutil
from pathlib import Path
from typing import Any

import build_report
import pytest

REPORT_DIR = Path(__file__).resolve().parent
SOURCES = REPORT_DIR / "sources.json"
ROOT = REPORT_DIR.parents[1]

BANNED_WORDS = (
    "better",
    "faster",
    "safer",
    "safe",
    "robust",
    "strong",
    "stronger",
    "secure",
    "significantly",
    "fully",
    "best",
    "superior",
    "improved",
    "improvement",
    "excellent",
    "great",
    "powerful",
    "seamless",
    "effective",
    "efficient",
)

REQUIRED_LIMIT_PHRASES = (
    "scripted provider, not a live language model",
    "no network",
    "no model time",
    "All data is synthetic",
    "One scenario was measured",
    "because of how the baseline fakes are built",
    "`undelegated_operation` ends in NOT_FOUND because the workflow has no attendant",
    "branch scoping, not a separate check of the grant audience",
    "not its refusal code",
    "schema validation",
    "not a cross-citizen consent test",
    "does not show zero leakage",
)


def cited_paths() -> dict[str, Path]:
    raw = json.loads(SOURCES.read_text(encoding="utf-8"))
    return {key: ROOT / value for key, value in raw.items()}


@pytest.fixture
def cited() -> dict[str, Any]:
    paths = cited_paths()
    return {
        "heldout": json.loads(paths["heldout"].read_text(encoding="utf-8")),
        "baseline": json.loads(paths["baseline"].read_text(encoding="utf-8")),
        "paths": paths,
    }


@pytest.fixture
def report_text(tmp_path: Path) -> str:
    out = tmp_path / "report.md"
    assert build_report.main(["--sources", str(SOURCES), "--out", str(out)]) == 0
    return out.read_text(encoding="utf-8")


def copy_sources(tmp_path: Path) -> tuple[Path, dict[str, Path]]:
    copies = {}
    for key, path in cited_paths().items():
        target = tmp_path / path.name
        shutil.copyfile(path, target)
        copies[key] = target
    sources = tmp_path / "sources.json"
    sources.write_text(
        json.dumps({key: str(path) for key, path in copies.items()}), encoding="utf-8"
    )
    return sources, copies


def numeric_leaves(node: Any) -> list[float]:
    if isinstance(node, bool):
        return []
    if isinstance(node, int | float):
        return [float(node)]
    if isinstance(node, dict):
        children = list(node.values())
    elif isinstance(node, list):
        children = node
    else:
        children = []
    values: list[float] = []
    for child in children:
        values.extend(numeric_leaves(child))
    return values


def allowed_numbers(held: dict[str, Any], base: dict[str, Any]) -> list[float]:
    allowed = numeric_leaves(held) + numeric_leaves(base)
    allowed += [len(held["results"]), len(base["limits"]), len(base["human_steps"])]
    allowed += [len(base["unauthorized_attempts"])]
    allowed += [base["n"] * len(base["unauthorized_attempts"])]
    per_scenario: dict[str, list[str]] = {}
    for row in held["results"]:
        per_scenario.setdefault(row["scenario"], []).append(row["outcome"])
    for outcomes in per_scenario.values():
        passed = outcomes.count("passed")
        allowed += [len(outcomes), passed, len(outcomes) - passed]
    for arm in ("baseline", "svagrant"):
        unauth = base["arms"][arm]["unauthorized_operation_execution"]
        allowed.append(sum(unauth["summary"]["succeeded_per_run"]))
        allowed.append(sum(unauth["summary"]["attempts_per_run"]))
        tally: dict[tuple[str, str, Any], int] = {}
        totals: dict[str, int] = {}
        entries = [entry for run in unauth["raw"] for entry in run]
        for entry in entries:
            totals[entry["attempt"]] = totals.get(entry["attempt"], 0) + 1
            for kind in ("outcome", "code"):
                key = (entry["attempt"], kind, entry[kind])
                tally[key] = tally.get(key, 0) + 1
        allowed += list(tally.values()) + list(totals.values())
        allowed.append(sum(1 for e in entries if e["outcome"] == "refused"))
        allowed.append(sum(1 for e in entries if e["outcome"] == "succeeded"))
    return allowed


def strip_ids(text: str) -> str:
    start = text.index(build_report.TABLE_START)
    end = text.index(build_report.TABLE_END) + len(build_report.TABLE_END)
    body = text[:start] + text[end:]
    body = re.sub(r"HELD-\d+", "", body)
    body = re.sub(r"ADR-\d+", "", body)
    return re.sub(r"\b38\.[1-5]\b", "", body)


def test_REPORT_every_number_traces_to_a_cited_file(
    cited: dict[str, Any], report_text: str
) -> None:
    allowed = allowed_numbers(cited["heldout"], cited["baseline"])
    body = strip_ids(report_text)
    tokens = re.findall(r"(?<![\w.])\d+(?:\.\d+)?", body)
    assert tokens, "the report body shows no numbers at all"
    untraced = []
    for token in tokens:
        decimals = len(token.split(".")[1]) if "." in token else 0
        tolerance = 0.5 * 10**-decimals
        if not any(abs(float(token) - value) < tolerance for value in allowed):
            untraced.append(token)
    assert untraced == []


def test_REPORT_cited_table_names_files_run_ids_and_timestamps(
    cited: dict[str, Any], report_text: str
) -> None:
    start = report_text.index(build_report.TABLE_START)
    end = report_text.index(build_report.TABLE_END)
    table = report_text[start:end]
    assert cited["paths"]["heldout"].name in table
    assert cited["paths"]["baseline"].name in table
    assert cited["baseline"]["run_id"] in table
    assert cited["baseline"]["generated_at"] in table
    assert cited["heldout"]["started_at"] in table


def test_REPORT_missing_cited_file_is_refused_and_nothing_is_written(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    sources, copies = copy_sources(tmp_path)
    copies["baseline"] = tmp_path / "absent-baseline.json"
    sources.write_text(
        json.dumps({key: str(path) for key, path in copies.items()}), encoding="utf-8"
    )
    out = tmp_path / "report.md"
    assert build_report.main(["--sources", str(sources), "--out", str(out)]) == 2
    assert "cited results file is missing" in capsys.readouterr().err
    assert not out.exists()


def test_REPORT_cited_file_without_a_required_field_is_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    sources, copies = copy_sources(tmp_path)
    data = json.loads(copies["baseline"].read_text(encoding="utf-8"))
    del data["arms"]["svagrant"]
    copies["baseline"].write_text(json.dumps(data), encoding="utf-8")
    out = tmp_path / "report.md"
    assert build_report.main(["--sources", str(sources), "--out", str(out)]) == 2
    assert "arms.svagrant" in capsys.readouterr().err
    assert not out.exists()


def test_REPORT_no_private_marker_or_token_in_report_or_cited_files(
    cited: dict[str, Any], report_text: str
) -> None:
    patterns = [
        r"TEST_PRIVATE_[A-Za-z0-9]",
        r"eyJ[A-Za-z0-9_-]{8,}\.",
        r"Bearer\s+\S{16,}",
    ]
    cited_text = [path.read_text(encoding="utf-8") for path in cited["paths"].values()]
    for pattern in patterns:
        assert not re.search(pattern, report_text)
        for text in cited_text:
            assert not re.search(pattern, text)


def test_REPORT_planted_private_marker_in_a_cited_copy_fails_the_build(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    sources, copies = copy_sources(tmp_path)
    data = json.loads(copies["heldout"].read_text(encoding="utf-8"))
    data["results"][0]["expected"] += " TEST_PRIVATE_planted123"
    copies["heldout"].write_text(json.dumps(data), encoding="utf-8")
    out = tmp_path / "report.md"
    assert build_report.main(["--sources", str(sources), "--out", str(out)]) == 2
    assert "private marker" in capsys.readouterr().err
    assert not out.exists()


def test_REPORT_word_list_is_not_empty() -> None:
    assert len(BANNED_WORDS) >= 10
    assert all(word == word.lower() and word for word in BANNED_WORDS)


def test_REPORT_has_no_comparatives_praise_or_dashes(report_text: str) -> None:
    lowered = report_text.lower()
    found = [w for w in BANNED_WORDS if re.search(rf"\b{w}\b", lowered)]
    assert found == []
    for line in report_text.splitlines():
        assert "—" not in line
        assert "–" not in line
        assert " - " not in line


def test_REPORT_states_every_limit(report_text: str) -> None:
    flat = " ".join(report_text.split())
    missing = [p for p in REQUIRED_LIMIT_PHRASES if p not in flat]
    assert missing == []


def test_REPORT_failed_heldout_test_is_listed_by_name(tmp_path: Path) -> None:
    sources, copies = copy_sources(tmp_path)
    data = json.loads(copies["heldout"].read_text(encoding="utf-8"))
    data["results"][0]["outcome"] = "failed"
    data["results"][0]["failure"] = "assertion"
    data["totals"]["passed"] -= 1
    data["totals"]["failed"] += 1
    copies["heldout"].write_text(json.dumps(data), encoding="utf-8")
    out = tmp_path / "report.md"
    assert build_report.main(["--sources", str(sources), "--out", str(out)]) == 0
    text = out.read_text(encoding="utf-8")
    assert data["results"][0]["test"] in text
    assert "docs/ISSUES_AND_FIXES.md" in text
    assert "No held-out test failed" not in text


def test_REPORT_does_not_pair_cross_service_with_not_found(report_text: str) -> None:
    flat = " ".join(report_text.split())
    sentences = re.split(r"(?<=[.!?])\s+", flat)
    paired = [
        sentence
        for sentence in sentences
        if "cross-service" in sentence.lower() and "NOT_FOUND" in sentence
    ]
    assert paired == []


def test_REPORT_channels_separate_cited_measurements_from_other_suites(
    report_text: str,
) -> None:
    measured = report_text.split("### Measured by the cited runs\n", 1)[1].split(
        "### Covered by other test suites, no numbers here\n", 1
    )[0]
    other = report_text.split("### Covered by other test suites, no numbers here\n", 1)[
        1
    ].split("## Held-out scenarios\n", 1)[0]
    for channel in (
        "Workflow, grant, consent and execution responses",
        "Gateway error bodies and response headers",
        "Gateway audit rows and captured application logs",
        "Captured model inputs",
    ):
        assert channel in measured
    for channel in (
        "Public service metadata",
        "Service response prompt injection",
        "Non-success and oversize service responses",
        "The MCP tool surface exposed to an agent",
    ):
        assert channel not in measured
        assert channel in other
    assert "python/agent/tests/test_AGENT_injection.py" in other
    assert "python/mcp/tests" in other


def test_REPORT_uncited_channels_name_existing_suites_without_numbers(
    report_text: str,
) -> None:
    other = report_text.split("### Covered by other test suites, no numbers here\n", 1)[
        1
    ].split("## Held-out scenarios\n", 1)[0]
    channels = [line for line in other.splitlines() if line.startswith("- ")]
    assert channels
    assert re.search(r"\d", other) is None
    for channel in channels:
        match = re.fullmatch(r"- [^`]+: `([^`]+)`", channel)
        assert match, f"channel lacks its covering suite: {channel}"
        suite = ROOT / match[1]
        assert suite.exists(), f"missing covering suite: {match[1]}"
        if suite.is_dir():
            assert list(suite.glob("test_*.py")), "suite contains no tests"
        else:
            assert suite.name.startswith("test_") and suite.suffix == ".py"
