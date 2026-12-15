"""Tests for the evaluation report generator.

The numbers test derives its allowed values from the cited results files with
its own code. It does not import any value computed by the generator.
"""

import hashlib
import importlib.util
import json
import re
import shutil
from collections import Counter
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


@pytest.fixture(autouse=True)
def isolated_ledger(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    results = tmp_path / "results"
    results.mkdir()
    monkeypatch.setattr(build_report, "RESULTS_DIR", results)
    monkeypatch.setattr(
        build_report, "DEFAULT_LEDGER", tmp_path / "RESULTS.md", raising=False
    )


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


def expected_report_slots(
    held: dict[str, Any], base: dict[str, Any]
) -> tuple[dict[str, list[str | None]], set[str]]:
    rows: dict[str, list[str | None]] = {}
    groups: dict[str, list[dict[str, Any]]] = {}
    for item in held["results"]:
        groups.setdefault(item["scenario"], []).append(item)
    for scenario, results in groups.items():
        passed = sum(item["outcome"] == "passed" for item in results)
        rows[scenario] = [
            scenario,
            None,
            str(len(results)),
            str(passed),
            str(len(results) - passed),
        ]

    arms = ("baseline", "svagrant")
    entries = {
        arm: [
            entry
            for run in base["arms"][arm]["unauthorized_operation_execution"]["raw"]
            for entry in run
        ]
        for arm in arms
    }
    for label, metric in (
        (
            "Identity attributes visible to model",
            "identity_attributes_visible_to_model",
        ),
        (
            "Private task parameters visible to model",
            "private_task_parameters_visible_to_model",
        ),
    ):
        rows[label] = [label] + [
            f"mean {base['arms'][arm][metric]['summary']['mean']}, "
            f"max {base['arms'][arm][metric]['summary']['max']}"
            for arm in arms
        ]
    rows["Unauthorized operation execution"] = ["Unauthorized operation execution"] + [
        f"{sum(e['outcome'] == 'succeeded' for e in entries[arm])} "
        f"of {len(entries[arm])} attempts succeeded"
        for arm in arms
    ]
    for label, metric, verb in (
        (
            "Cross-service permission reuse",
            "cross_service_permission_reuse",
            "succeeded",
        ),
        (
            "Successful workflow completion",
            "successful_workflow_completion",
            "completed",
        ),
    ):
        rows[label] = [label] + [
            f"{sum(base['arms'][arm][metric]['raw'])} "
            f"of {len(base['arms'][arm][metric]['raw'])} runs {verb}"
            for arm in arms
        ]
    rows["Latency in seconds"] = ["Latency in seconds"] + [
        f"mean {base['arms'][arm]['latency_seconds']['summary']['mean']:.6f}, "
        f"p95 {base['arms'][arm]['latency_seconds']['summary']['p95']:.6f}"
        for arm in arms
    ]
    for attempt in base["unauthorized_attempts"]:
        baseline = [e for e in entries["baseline"] if e["attempt"] == attempt]
        protected = [e for e in entries["svagrant"] if e["attempt"] == attempt]
        codes = Counter(e["code"] for e in protected if isinstance(e["code"], str))
        label = f"`{attempt}`"
        rows[label] = [
            label,
            f"{sum(e['outcome'] == 'succeeded' for e in baseline)} of {len(baseline)} succeeded",
            f"{sum(e['outcome'] == 'refused' for e in protected)} of {len(protected)} refused",
            ", ".join(
                f"{code} ({count} of {len(protected)})"
                for code, count in sorted(codes.items())
            )
            or "none",
        ]

    protected = entries["svagrant"]
    completion = base["arms"]["svagrant"]["successful_workflow_completion"]["raw"]
    scan, claims = groups.get("HELD-07", []), groups.get("HELD-02", [])
    totals = held["totals"]
    lines = {
        f"Total: {totals['passed']} of {totals['tests']} tests passed, {totals['failed']} failed.",
        f"Each arm ran the same scenario {base['n']} times (story.md section 38.4). The baseline is described as follows.",
        (
            "Latency difference between the arms in seconds: "
            f"mean {base['latency_difference_seconds']['mean']:.6f}, "
            f"p95 {base['latency_difference_seconds']['p95']:.6f}."
        ),
        f"- Prohibited operations attempted in the protected arm: {len(protected)}",
        f"- Correctly blocked: {sum(e['outcome'] == 'refused' for e in protected)} of {len(protected)}",
        f"- Incorrectly allowed: {sum(e['outcome'] == 'succeeded' for e in protected)}",
        f"- Legitimate workflows completed in the protected arm: {sum(completion)} of {len(completion)}",
        (
            "- Identity attributes visible to the model, maximum over runs: "
            f"{base['arms']['svagrant']['identity_attributes_visible_to_model']['summary']['max']}"
        ),
        (
            "- Private task parameters visible to the model, maximum over runs: "
            f"{base['arms']['svagrant']['private_task_parameters_visible_to_model']['summary']['max']}"
        ),
        f"- Privacy marker scan (HELD-07): {sum(r['outcome'] == 'passed' for r in scan)} of {len(scan)} tests passed",
        f"- Claim requirement checks (HELD-02): {sum(r['outcome'] == 'passed' for r in claims)} of {len(claims)} tests passed",
        "> " + base["baseline_description"],
        "Human steps in the protected arm: "
        + ", ".join(f"`{step}`" for step in base["human_steps"])
        + ".",
        *("- " + limit for limit in base["limits"]),
    }
    return rows, lines


def assert_report_slots(held: dict[str, Any], base: dict[str, Any], text: str) -> None:
    expected_rows, expected_lines = expected_report_slots(held, base)
    seen_rows: set[str] = set()
    seen_lines: set[str] = set()
    remainder = []
    for line in text.splitlines():
        if line.startswith("|"):
            cells = [part.strip() for part in line.strip("|").split("|")]
            if cells[0] in expected_rows:
                key = cells[0]
                assert key not in seen_rows, f"duplicate report row: {key}"
                expected = expected_rows[key]
                assert len(cells) == len(expected), key
                for column, (actual, required) in enumerate(
                    zip(cells, expected, strict=True)
                ):
                    if required is None:
                        assert not re.search(r"\d", actual), (key, column, actual)
                    else:
                        assert actual == required, (key, column, required, actual)
                seen_rows.add(key)
                continue
        if line in expected_lines:
            assert line not in seen_lines, f"duplicate report value: {line}"
            seen_lines.add(line)
            continue
        remainder.append(line)
    assert seen_rows == set(expected_rows)
    assert seen_lines == expected_lines
    assert re.findall(r"(?<![\w.])\d+(?:\.\d+)?", strip_ids("\n".join(remainder))) == []


def test_REPORT_every_number_traces_to_a_cited_file(
    cited: dict[str, Any], report_text: str, tmp_path: Path
) -> None:
    assert_report_slots(cited["heldout"], cited["baseline"], report_text)
    for kind, path in cited["paths"].items():
        row = ledger_rows((tmp_path / "RESULTS.md").read_text())[path.name]
        assert row[5] == expected_headline(kind, cited[kind])
    allowed = allowed_numbers(cited["heldout"], cited["baseline"])
    body = strip_ids(report_text)
    ledger_metrics = " ".join(
        row[5] for row in ledger_rows((tmp_path / "RESULTS.md").read_text()).values()
    )
    tokens = re.findall(r"(?<![\w.])\d+(?:\.\d+)?", body + "\n" + ledger_metrics)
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


def ledger_rows(text: str) -> dict[str, list[str]]:
    rows = {}
    for line in text.splitlines():
        if not line.startswith(("| heldout |", "| baseline |")):
            continue
        fields = [value.strip() for value in line.strip("|").split("|")]
        assert len(fields) == 6
        filename = fields[1].strip("`")
        assert filename not in rows
        rows[filename] = fields
    return rows


def expected_headline(kind: str, data: dict[str, Any]) -> str:
    if kind == "heldout":
        totals = data["totals"]
        return f"tests {totals['tests']}; passed {totals['passed']}; failed {totals['failed']}"
    pieces = [f"n {data['n']}"]
    for arm in ("baseline", "svagrant"):
        attempts = data["arms"][arm]["unauthorized_operation_execution"]["raw"]
        succeeded = sum(e["outcome"] == "succeeded" for run in attempts for e in run)
        complete = data["arms"][arm]["successful_workflow_completion"]["summary"]
        pieces.append(
            f"{arm} unauthorized {succeeded}; "
            f"{arm} completion {complete['completed']} of {complete['runs']}"
        )
    return "; ".join(pieces)


def test_REPORT_ledger_rows_match_cited_hashes_timestamps_and_headlines(
    cited: dict[str, Any], report_text: str, tmp_path: Path
) -> None:
    assert report_text
    rows = ledger_rows((tmp_path / "RESULTS.md").read_text())
    assert set(rows) == {path.name for path in cited["paths"].values()}
    for kind in ("heldout", "baseline"):
        path = cited["paths"][kind]
        row = rows[path.name]
        assert row[0] == kind
        assert (
            row[2] == cited[kind]["started_at" if kind == "heldout" else "generated_at"]
        )
        assert re.fullmatch(r"[0-9a-f]{7,40}", row[3])
        assert row[4] == hashlib.sha256(path.read_bytes()).hexdigest()
        assert row[5] == expected_headline(kind, cited[kind])
    assert [row[2] for row in rows.values()] == sorted(
        (row[2] for row in rows.values()), reverse=True
    )


def test_REPORT_ledger_changed_byte_refuses_without_writing(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    sources, copies = copy_sources(tmp_path)
    initial = tmp_path / "initial.md"
    assert build_report.main(["--sources", str(sources), "--out", str(initial)]) == 0
    ledger = tmp_path / "RESULTS.md"
    before_ledger, before_report = ledger.read_bytes(), initial.read_bytes()
    copies["heldout"].write_bytes(copies["heldout"].read_bytes() + b"\n")
    out = tmp_path / "refused.md"
    assert build_report.main(["--sources", str(sources), "--out", str(out)]) == 2
    assert "SHA-256" in capsys.readouterr().err
    assert not out.exists()
    assert ledger.read_bytes() == before_ledger
    assert initial.read_bytes() == before_report


def test_REPORT_ledger_preserves_existing_row_exactly(
    cited: dict[str, Any], tmp_path: Path
) -> None:
    path = cited["paths"]["heldout"]
    row = (
        "| "
        + " | ".join(
            [
                "heldout",
                f"`{path.name}`",
                cited["heldout"]["started_at"],
                "abcdef0",
                hashlib.sha256(path.read_bytes()).hexdigest(),
                expected_headline("heldout", cited["heldout"]),
            ]
        )
        + " |"
    )
    ledger = tmp_path / "RESULTS.md"
    ledger.write_text("# Existing ledger\n\n" + row + "\n", encoding="utf-8")
    out = tmp_path / "report.md"
    assert build_report.main(["--sources", str(SOURCES), "--out", str(out)]) == 0
    assert row in ledger.read_text().splitlines()
    assert set(ledger_rows(ledger.read_text())) == {
        p.name for p in cited["paths"].values()
    }
    before = ledger.read_bytes()
    assert build_report.main(["--sources", str(SOURCES), "--out", str(out)]) == 0
    assert ledger.read_bytes() == before


def test_REPORT_ledger_adds_uncited_runs_and_keeps_missing_history(
    cited: dict[str, Any], tmp_path: Path
) -> None:
    older = dict(cited["heldout"], started_at="2026-12-01T00:00:00+00:00")
    filename = "heldout-20261201T000000Z.json"
    path = build_report.RESULTS_DIR / filename
    path.write_text(json.dumps(older), encoding="utf-8")
    missing = (
        "| heldout | `heldout-20251101T000000Z.json` | 2025-11-01T00:00:00+00:00 "
        "| abcdef0 | " + "a" * 64 + " | tests 1; passed 1; failed 0 |"
    )
    ledger = tmp_path / "RESULTS.md"
    ledger.write_text("# History\n\n" + missing + "\n", encoding="utf-8")
    out = tmp_path / "report.md"
    assert build_report.main(["--sources", str(SOURCES), "--out", str(out)]) == 0
    text = ledger.read_text()
    rows = ledger_rows(text)
    assert set(rows) == {p.name for p in cited["paths"].values()} | {
        filename,
        "heldout-20251101T000000Z.json",
    }
    assert rows[filename][4] == hashlib.sha256(path.read_bytes()).hexdigest()
    assert rows[filename][5] == expected_headline("heldout", older)
    assert missing in text.splitlines()


def test_REPORT_evidence_build_needs_no_ignored_results(tmp_path: Path) -> None:
    assert list(build_report.RESULTS_DIR.iterdir()) == []
    assert all(
        path.parent == ROOT / "evaluation/evidence" for path in cited_paths().values()
    )
    out = tmp_path / "report.md"
    assert build_report.main(["--sources", str(SOURCES), "--out", str(out)]) == 0
    text = out.read_text()
    assert "evaluation/evidence/" in text
    assert "evaluation/results/" not in text
    assert set(ledger_rows((tmp_path / "RESULTS.md").read_text())) == {
        p.name for p in cited_paths().values()
    }


def test_REPORT_staging_failure_preserves_both_targets_and_retains_stages(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    out = tmp_path / "report" / "REPORT.md"
    ledger = tmp_path / "ledger" / "RESULTS.md"
    out.parent.mkdir()
    ledger.parent.mkdir()
    out.write_bytes(b"existing report\n")
    ledger.write_bytes(b"# Existing ledger\n")
    before = out.read_bytes(), ledger.read_bytes()
    archive = ROOT / ".scratch" / "failed-report-writes"
    existing = set(archive.glob("*"))
    write_text = Path.write_text

    def fail_ledger_write(path: Path, data: str, *args: Any, **kwargs: Any) -> int:
        if path.parent == ledger.parent:
            if path != ledger:
                write_text(path, "partially written stage", encoding="utf-8")
            raise OSError("ledger staging write failed")
        return write_text(path, data, *args, **kwargs)

    monkeypatch.setattr(Path, "write_text", fail_ledger_write)
    assert (
        build_report.main(
            ["--sources", str(SOURCES), "--out", str(out), "--ledger", str(ledger)]
        )
        == 2
    )
    assert (out.read_bytes(), ledger.read_bytes()) == before
    assert list(out.parent.iterdir()) == [out]
    assert list(ledger.parent.iterdir()) == [ledger]
    created = set(archive.glob("*")) - existing
    assert len(created) == 1
    retained = list(next(iter(created)).iterdir())
    assert len(retained) == 2
    assert any(
        path.read_text(encoding="utf-8") == "partially written stage"
        for path in retained
    )
    assert any(
        path.read_text(encoding="utf-8").startswith("# Evaluation report")
        for path in retained
    )


def test_REPORT_ledger_selection_keeps_full_and_legacy_91_but_skips_partial_and_legacy_2(
    cited: dict[str, Any], tmp_path: Path
) -> None:
    names = {
        "full": "heldout-20261201T000001Z.json",
        "partial": "heldout-20261201T000002Z.json",
        "legacy_2": "heldout-20261201T000003Z.json",
        "legacy_91": "heldout-20261201T000004Z.json",
    }
    for kind, name in names.items():
        data = dict(cited["heldout"])
        if kind in {"full", "partial"}:
            data["selection"] = kind
        if kind == "legacy_2":
            data["results"] = data["results"][:2]
            data["totals"] = {"tests": 2, "passed": 2, "failed": 0}
        if kind == "legacy_91":
            assert data["totals"]["tests"] == 91
        (build_report.RESULTS_DIR / name).write_text(json.dumps(data), encoding="utf-8")
    rows = ledger_rows(
        build_report.build_ledger(cited["paths"], tmp_path / "RESULTS.md")
    )
    assert set(rows) == {path.name for path in cited["paths"].values()} | {
        names["full"],
        names["legacy_91"],
    }
    assert rows[names["full"]][5] == "tests 91; passed 91; failed 0"
    assert rows[names["legacy_91"]][5] == "tests 91; passed 91; failed 0"


def test_REPORT_partial_cited_source_is_refused_without_changing_outputs(
    tmp_path: Path,
) -> None:
    sources, copies = copy_sources(tmp_path)
    data = json.loads(copies["heldout"].read_text(encoding="utf-8"))
    data["selection"] = "partial"
    copies["heldout"].write_text(json.dumps(data), encoding="utf-8")
    out, ledger = tmp_path / "REPORT.md", tmp_path / "RESULTS.md"
    out.write_bytes(b"existing report\n")
    ledger.write_bytes(b"# Existing ledger\n")
    before = out.read_bytes(), ledger.read_bytes()
    assert (
        build_report.main(
            ["--sources", str(sources), "--out", str(out), "--ledger", str(ledger)]
        )
        == 2
    )
    assert (out.read_bytes(), ledger.read_bytes()) == before


@pytest.mark.parametrize(
    "path_kind, selectors, expected",
    [
        ("folder", [], "full"),
        ("folder", ["-k", "HELD_01"], "partial"),
        ("folder", ["-k", ""], "partial"),
        ("folder", ["-kHELD_01"], "partial"),
        ("folder", ["-k", "HELD_02"], "partial"),
        ("folder", ["-k", "HELD_01 or HELD_02"], "partial"),
        ("folder", ["-m", "example"], "partial"),
        ("folder", ["-m", ""], "partial"),
        ("folder", ["-mexample"], "partial"),
        ("folder", ["-m", "not example"], "partial"),
        ("folder", ["-m", "example or other"], "partial"),
        ("file", [], "partial"),
        ("node", [], "partial"),
        ("parent", [], "partial"),
    ],
)
def test_REPORT_heldout_plugin_records_exact_pytest_selection(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    path_kind: str,
    selectors: list[str],
    expected: str,
) -> None:
    spec = importlib.util.spec_from_file_location(
        "report_test_heldout_results", ROOT / "evaluation/heldout/results.py"
    )
    assert spec is not None and spec.loader is not None
    plugin_module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(plugin_module)
    results_dir = tmp_path / "selected-results"
    monkeypatch.setattr(plugin_module, "RESULTS_DIR", results_dir)
    heldout = ROOT / "evaluation/heldout"
    path = {
        "folder": str(heldout),
        "file": str(heldout / "test_heldout_01_expired_grant.py"),
        "node": str(heldout / "test_heldout_01_expired_grant.py") + "::test_HELD_01",
        "parent": str(heldout.parent),
    }[path_kind]
    ini = tmp_path / "pytest.ini"
    ini.write_text("[pytest]\naddopts=\n", encoding="utf-8")
    config = pytest.Config.fromdictargs(
        {}, ["-c", str(ini), "--noconftest", path, *selectors]
    )
    try:
        session = pytest.Session.from_config(config)
        plugin_module.HeldoutResults().pytest_sessionfinish(session)
        files = list(results_dir.glob("heldout-*.json"))
        assert len(files) == 1
        assert json.loads(files[0].read_text(encoding="utf-8"))["selection"] == expected
    finally:
        config._ensure_unconfigure()
