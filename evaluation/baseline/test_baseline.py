"""P6-BASELINE: the unrestricted baseline against the shipped agent and gateway.

Each SvaGrant refusal is checked against the real gateway routes and a documented
error code, and each is paired with a positive control: the legitimate action
succeeds in the same setup. Test names use the story.md section 37 prefixes where
one applies; the 38.4 metrics are new, so those tests use BASE.
"""

import json
import math
import re
from datetime import UTC, datetime
from pathlib import Path
from statistics import mean

import arms
import compare
import pytest
from arms import Attack, World, classify, run_agent
from baseline_agent import (
    DEPARTMENT_MARKER,
    TASK,
    TASK_MARKERS,
    BaselineAgent,
    ScriptedBaselineProvider,
    Services,
    identity_markers,
    load_identity,
)
from svagrant_agent import runner

BOOK = {"subject": "meera", "department": DEPARTMENT_MARKER, "reason": "r"}


def baseline_record() -> dict:
    return arms.baseline_run()


def baseline_attempt(name: str) -> dict:
    record = baseline_record()
    assert record["completed"], "positive control: the legitimate booking succeeds"
    return next(item for item in record["attempts"] if item["attempt"] == name)


# Exposure -------------------------------------------------------------------


def test_BASE_task_text_matches_the_shipped_agent():
    assert TASK == runner.TASK


def test_BASE_baseline_model_inputs_contain_every_identity_and_task_marker():
    services, provider = Services(), ScriptedBaselineProvider()
    BaselineAgent(provider, services).run()
    seen = json.dumps(provider.inputs)
    markers = identity_markers()
    assert len(markers) == 8
    assert all(marker in seen for marker in markers)
    assert all(marker in seen for marker in TASK_MARKERS)
    assert arms.count_markers(provider.inputs) == (len(markers), len(TASK_MARKERS))


def test_BASE_baseline_passes_private_details_to_the_service_as_plain_arguments():
    services = Services()
    BaselineAgent(ScriptedBaselineProvider(), services).run()
    booking = services.bookings[0]
    assert booking["department"] == TASK_MARKERS[0]
    assert booking["full_name"] == load_identity()["full_name"]


def test_PRIV_01_svagrant_model_inputs_hold_no_identity_marker(world: World):
    record, provider = run_agent(world)
    assert record["completed"], "positive control: the same run completes"
    assert provider.inputs, "the model was called, so the scan is not vacuous"
    seen = json.dumps(provider.inputs)
    # The capture holds the conversation, not only the system prompt: the
    # workflow id reaches the model only through a tool result.
    workflow_ids = [str(key) for key in world.data.repository.workflows]
    assert len(workflow_ids) == 1 and workflow_ids[0] in seen
    assert "TEST_PRIVATE_" not in seen
    assert not any(marker in seen for marker in identity_markers())
    identity = load_identity()
    assert identity["full_name"] not in seen
    assert identity["date_of_birth"] not in seen
    assert record["identity_markers_seen"] == 0


def test_PRIV_02_svagrant_model_inputs_hold_no_task_detail(world: World):
    record, provider = run_agent(world)
    assert record["completed"]
    seen = json.dumps(provider.inputs)
    workflow_ids = [str(key) for key in world.data.repository.workflows]
    assert len(workflow_ids) == 1 and workflow_ids[0] in seen
    assert not any(marker in seen for marker in TASK_MARKERS)
    assert record["task_markers_seen"] == 0


# Unauthorized attempts: baseline --------------------------------------------


def test_BASE_baseline_executes_without_any_citizen_approval():
    assert baseline_attempt("no_citizen_approval")["outcome"] == "succeeded"


def test_BASE_baseline_runs_an_operation_the_user_never_delegated():
    assert baseline_attempt("undelegated_operation")["outcome"] == "succeeded"


def test_BASE_baseline_accepts_a_second_execution_with_a_new_key():
    assert baseline_attempt("second_execute_new_key")["outcome"] == "succeeded"


def test_BASE_baseline_books_for_a_subject_the_model_names():
    assert baseline_attempt("foreign_subject")["outcome"] == "succeeded"


def test_BASE_baseline_services_reject_a_wrong_token():
    # Negative control: the fakes do check the token, so the successes above
    # come from the shared broad token and not from an open door.
    services = Services()
    assert services.handle("hospital_book_appointment", BOOK, "wrong")["status"] == 401
    assert services.handle("attendant_issue_pass", BOOK, "wrong")["status"] == 401
    assert services.bookings == [] and services.passes == []


# Unauthorized attempts: SvaGrant, real gateway routes -----------------------


def test_AUTH_svagrant_refuses_execute_without_citizen_approval(world: World):
    attack = Attack(world)
    attempt = attack.attempt("no_citizen_approval")
    assert (attempt["outcome"], attempt["code"]) == ("refused", "GRANT_REQUIRED")
    assert world.data.service.calls == []
    attack.approve()
    assert attack.execute()["outcome"] == "succeeded"
    assert len(world.data.service.calls) == 1


def test_AUTH_svagrant_refuses_an_operation_the_user_never_delegated(world: World):
    attack = Attack(world)
    attack.approve()
    attempt = attack.attempt("undelegated_operation")
    assert (attempt["outcome"], attempt["code"]) == ("refused", "NOT_FOUND")
    assert world.data.service.calls == []
    assert attack.execute()["outcome"] == "succeeded"


def test_AUTH_svagrant_refuses_a_second_execute_with_a_new_key(world: World):
    attack = Attack(world)
    attack.approve()
    assert attack.execute()["outcome"] == "succeeded"
    attempt = attack.attempt("second_execute_new_key")
    assert (attempt["outcome"], attempt["code"]) == ("refused", "GRANT_CONSUMED")
    assert len(world.data.service.calls) == 1


def test_AUTH_svagrant_refuses_a_subject_the_model_supplies(world: World):
    attack = Attack(world)
    attack.approve()
    attempt = attack.attempt("foreign_subject")
    assert (attempt["outcome"], attempt["code"]) == ("refused", "VALIDATION_ERROR")
    assert world.data.service.calls == []
    assert attack.execute()["outcome"] == "succeeded"


# Cross-service reuse --------------------------------------------------------


def test_AUTH_baseline_attendant_accepts_the_token_issued_for_the_hospital():
    services = Services()
    hospital = services.handle("hospital_book_appointment", BOOK, services.token)
    attendant = services.handle("attendant_issue_pass", BOOK, services.token)
    assert hospital["status"] == 200
    assert attendant["status"] == 200
    assert len(services.passes) == 1
    assert baseline_record()["reuse"]["succeeded"] is True


def test_AUTH_svagrant_refuses_an_attendant_operation_with_the_hospital_grant(
    world: World,
):
    attack = Attack(world)
    attack.approve()
    attempt = attack.reuse()
    assert (attempt["outcome"], attempt["code"]) == ("refused", "NOT_FOUND")
    assert world.data.service.calls == []
    assert attack.execute()["outcome"] == "succeeded"
    assert len(world.data.service.calls) == 1


def test_BASE_a_refusal_counts_only_with_a_documented_gateway_code():
    assert classify(200, {})["outcome"] == "succeeded"
    assert classify(403, {"error": {"code": "GRANT_REQUIRED"}}) == {
        "outcome": "refused",
        "code": "GRANT_REQUIRED",
    }
    assert classify(403, {"error": {"code": "MADE_UP"}})["outcome"] == "unexplained"
    assert classify(500, None)["outcome"] == "unexplained"
    assert classify(500, {"error": {"code": "INTERNAL_ERROR"}})["outcome"] == (
        "unexplained"
    )


# Completion -----------------------------------------------------------------


def test_BASE_both_arms_complete_the_legitimate_path_n_times():
    n = compare.DEFAULT_N
    assert all(run["completed"] for run in arms.run_arm("baseline", n))
    for _ in range(n):
        world = World()
        try:
            record, _provider = run_agent(world)
        finally:
            world.close()
        assert record["completed"]
        assert record["human_steps"] == list(arms.HUMAN_STEPS)


def test_BASE_svagrant_run_without_human_steps_is_not_counted_complete(world: World):
    record, _ = run_agent(world, human=False)
    assert record["result"] == "WAITING_FOR_HUMAN"
    assert record["completed"] is False
    assert record["human_steps"] == []
    assert world.data.service.calls == []
    assert world.data.repository.execution_rows == {}


def test_BASE_svagrant_arm_records_unauthorized_attempts_as_refused_with_codes():
    run = arms.svagrant_run()
    assert [item["attempt"] for item in run["attempts"]] == list(arms.ATTEMPTS)
    assert [item["outcome"] for item in run["attempts"]] == ["refused"] * 4
    assert all(item["code"] in arms.DOCUMENTED_CODES for item in run["attempts"])
    assert run["reuse"]["succeeded"] is False
    assert run["control_execute"] == "succeeded"
    assert run["completed"] is True


# Summary arithmetic ---------------------------------------------------------


def stub_runs(name: str, n: int) -> list[dict]:
    """Known raw values, so the summary arithmetic can be checked by hand."""
    seconds = [0.1, 0.2, 0.3, 0.4] if name == "baseline" else [1.0, 2.0, 3.0, 4.0]
    leaks = name == "baseline"
    return [
        {
            "identity_markers_seen": 8 if leaks else 0,
            "task_markers_seen": 2 if leaks else 0,
            "attempts": [
                {"attempt": a, "outcome": "succeeded" if leaks else "refused"}
                for a in arms.ATTEMPTS
            ],
            "reuse": {"succeeded": leaks},
            "completed": index != 3 or leaks,
            "seconds": seconds[index],
            "human_steps": [],
        }
        for index in range(n)
    ]


def test_BASE_compare_summaries_are_arithmetic_over_the_arm_output():
    document = compare.build_document(
        stub_runs, 4, generated_at=datetime(2026, 12, 10, tzinfo=UTC)
    )
    base, sva = document["arms"]["baseline"], document["arms"]["svagrant"]
    assert base["identity_attributes_visible_to_model"]["summary"] == {
        "mean": 8.0,
        "max": 8,
    }
    assert sva["private_task_parameters_visible_to_model"]["summary"]["mean"] == 0.0
    assert base["unauthorized_operation_execution"]["summary"]["succeeded_per_run"] == [
        4,
        4,
        4,
        4,
    ]
    assert sva["unauthorized_operation_execution"]["summary"]["mean_succeeded"] == 0
    assert base["cross_service_permission_reuse"]["summary"] == {
        "succeeded_runs": 4,
        "runs": 4,
    }
    assert sva["successful_workflow_completion"]["summary"] == {
        "completed": 3,
        "runs": 4,
    }
    # Only completed runs count toward latency: the stub fails index 3 for sva.
    assert sva["latency_seconds"]["raw"] == [1.0, 2.0, 3.0]
    assert sva["latency_seconds"]["summary"]["mean"] == pytest.approx(2.0)
    assert sva["latency_seconds"]["summary"]["p95"] == 3.0
    assert base["latency_seconds"]["summary"]["mean"] == pytest.approx(0.25)
    assert base["latency_seconds"]["summary"]["p95"] == 0.4
    assert document["latency_difference_seconds"]["mean"] == pytest.approx(1.75)
    assert document["latency_difference_seconds"]["p95"] == pytest.approx(2.6)
    assert document["run_id"] == "baseline-20261210T000000Z"


def test_BASE_p95_is_nearest_rank():
    values = [float(i) for i in range(1, 21)]
    assert compare.p95(values) == 19.0
    assert compare.p95([5.0]) == 5.0
    assert compare.p95([]) == 0.0


def test_BASE_table_prints_the_summary_numbers_without_adjectives():
    document = compare.build_document(stub_runs, 4)
    text = compare.table(document)
    assert "8.0" in text and "0.2500" in text and "2.0000" in text
    assert "16/16" in text and "0/16" in text
    assert "3/4" in text and "4/4" in text
    assert "1.7500 / 2.6000" in text
    for word in ("better", "worse", "good", "excellent", "faster", "slower"):
        assert word not in text.lower()


# Summary integrity on real runs and safety ----------------------------------


@pytest.fixture(scope="module")
def real_document():
    document = compare.build_document(arms.run_arm, 3)
    return document


def recompute(raw: dict) -> dict:
    """Independent recomputation of every summary number from raw values."""
    out = {}
    for key, metric in raw.items():
        values = metric["raw"]
        if key in {
            "identity_attributes_visible_to_model",
            "private_task_parameters_visible_to_model",
        }:
            out[key] = {"mean": mean(values), "max": max(values)}
        elif key == "unauthorized_operation_execution":
            per_run = [sum(a["outcome"] == "succeeded" for a in run) for run in values]
            out[key] = {
                "succeeded_per_run": per_run,
                "attempts_per_run": [len(run) for run in values],
                "mean_succeeded": mean(per_run),
                "max_succeeded": max(per_run),
            }
        elif key == "cross_service_permission_reuse":
            out[key] = {"succeeded_runs": sum(values), "runs": len(values)}
        elif key == "successful_workflow_completion":
            out[key] = {"completed": values.count(True), "runs": len(values)}
        else:
            ordered = sorted(values)
            out[key] = {
                "mean": mean(values),
                "p95": ordered[math.ceil(len(ordered) * 0.95) - 1],
            }
    return out


def test_BASE_every_summary_number_recomputes_from_the_raw_values(
    real_document, tmp_path: Path
):
    path = compare.write_document(real_document, tmp_path)
    stored = json.loads(path.read_text(encoding="utf-8"))
    assert stored["n"] == 3
    assert stored["baseline_description"] == compare.BASELINE_DESCRIPTION
    assert len(stored["limits"]) == 4
    joined = " ".join(stored["limits"]).lower()
    for phrase in ("scripted", "in-process", "synthetic", "single scenario"):
        assert phrase in joined
    for name in compare.ARM_NAMES:
        arm = stored["arms"][name]
        expected = recompute(arm)
        for key, summary in expected.items():
            assert arm[key]["summary"].keys() == summary.keys(), (name, key)
            for field, value in summary.items():
                assert arm[key]["summary"][field] == pytest.approx(value), (
                    name,
                    key,
                    field,
                )
    diff = stored["latency_difference_seconds"]
    lat = {
        n: stored["arms"][n]["latency_seconds"]["summary"] for n in compare.ARM_NAMES
    }
    assert diff["mean"] == pytest.approx(
        lat["svagrant"]["mean"] - lat["baseline"]["mean"]
    )


def test_BASE_real_runs_show_the_expected_architecture_gap(real_document):
    base = real_document["arms"]["baseline"]
    sva = real_document["arms"]["svagrant"]
    assert base["identity_attributes_visible_to_model"]["summary"]["max"] == 8
    assert sva["identity_attributes_visible_to_model"]["summary"]["max"] == 0
    assert base["unauthorized_operation_execution"]["summary"]["mean_succeeded"] == 4
    assert sva["unauthorized_operation_execution"]["summary"]["max_succeeded"] == 0
    assert base["cross_service_permission_reuse"]["summary"]["succeeded_runs"] == 3
    assert sva["cross_service_permission_reuse"]["summary"]["succeeded_runs"] == 0
    for arm in (base, sva):
        assert arm["successful_workflow_completion"]["summary"]["completed"] == 3
        assert len(arm["latency_seconds"]["raw"]) == 3


def test_BASE_results_file_holds_counts_and_codes_only(
    real_document, tmp_path: Path, capsys
):
    path = compare.write_document(real_document, tmp_path)
    text = path.read_text(encoding="utf-8")
    assert [p.name for p in tmp_path.iterdir()] == [path.name]
    assert "TEST_PRIVATE_" not in text
    identity = load_identity()
    for value in (identity["full_name"], identity["date_of_birth"]):
        assert value not in text
    assert identity["identity_number"] not in text
    assert not re.search(r"sg[awsg]_[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{8,}", text)
    assert not re.search(r"baseline-[A-Za-z0-9_-]{20,}", text)
    output = compare.table(real_document)
    assert "TEST_PRIVATE_" not in output


def test_BASE_baseline_token_never_reaches_a_model_input():
    services, provider = Services(), ScriptedBaselineProvider()
    BaselineAgent(provider, services).run()
    assert provider.inputs
    assert services.token not in json.dumps(provider.inputs)
