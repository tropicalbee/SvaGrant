"""Pytest plugin that stores one JSON record per held-out scenario."""

import json
import re
from datetime import UTC, datetime
from pathlib import Path

import pytest

RESULTS_DIR = Path(__file__).resolve().parents[1] / "results"
SCENARIO = re.compile(r"^test_(HELD_\d+)_")
SECRET_SHAPES = (
    re.compile(r"eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){0,2}"),
    re.compile(r"sg[awsg]_[A-Za-z0-9_-]{20,}"),
    re.compile(r"TEST_(?:PRIVATE|NONCE)_[A-Za-z0-9_]+"),
    re.compile(r"[A-Za-z0-9_-]{40,}"),
)


def redact(text: str) -> str:
    for shape in SECRET_SHAPES:
        text = shape.sub("[redacted]", text)
    return text


def selection(config: pytest.Config) -> str:
    arguments = (*config.invocation_params.args, *config.getini("addopts"))
    if (
        config.option.keyword
        or config.option.markexpr
        or any(
            argument.startswith(("-k", "-m"))
            or argument.split("=", 1)[0] in {"--keyword", "--markexpr"}
            for argument in arguments
        )
    ):
        return "partial"
    heldout = Path(__file__).resolve().parent
    if not config.args or any(
        "::" in argument
        or (config.invocation_params.dir / argument).resolve() != heldout
        for argument in config.args
    ):
        return "partial"
    return "full"


class HeldoutResults:
    def __init__(self) -> None:
        self.records: list[dict] = []
        self.started = datetime.now(UTC)

    @pytest.hookimpl(hookwrapper=True)
    def pytest_runtest_makereport(self, item, call):
        outcome = yield
        report = outcome.get_result()
        if report.when == "call" or (report.when == "setup" and report.failed):
            match = SCENARIO.match(item.name.split("[")[0])
            doc = (getattr(item.function, "__doc__", None) or "").strip()
            self.records.append(
                {
                    "scenario": match.group(1).replace("_", "-") if match else None,
                    "test": item.name,
                    "outcome": "passed" if report.passed else "failed",
                    "expected": " ".join(doc.split()),
                    "failure": redact(report.longreprtext) if report.failed else None,
                }
            )

    def pytest_sessionfinish(self, session) -> None:
        passed = sum(item["outcome"] == "passed" for item in self.records)
        document = {
            "started_at": self.started.isoformat(),
            "selection": selection(session.config),
            "totals": {
                "tests": len(self.records),
                "passed": passed,
                "failed": len(self.records) - passed,
            },
            "results": self.records,
        }
        RESULTS_DIR.mkdir(parents=True, exist_ok=True)
        stamp = self.started.strftime("%Y%m%dT%H%M%SZ")
        (RESULTS_DIR / f"heldout-{stamp}.json").write_text(
            json.dumps(document, indent=2) + "\n", encoding="utf-8"
        )
