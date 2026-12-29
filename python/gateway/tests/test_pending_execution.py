"""AUTH-12: the agent can find a booking that is not settled, and nobody else can."""

from dataclasses import replace

import pytest
from test_dead_ends import agent_view
from test_execution import env as env
from test_long_waits import citizen_views
from test_trace import MemoryCalls

from svagrant_gateway.execution.client import Failure, Unknown

__all__ = ["env"]
FIELD = "pending_execution_id"


def unanswered(env) -> tuple[dict, str]:
    """A booking sent to the service with no answer."""
    workflow, _, _ = env.prepared()
    env.data.service.result = Unknown()
    sent = env.execute(workflow).json()
    assert sent["state"] == "UNKNOWN"
    return workflow, sent["execution_id"]


@pytest.mark.parametrize("stored", ["AUTHORIZED", "IN_PROGRESS", "UNKNOWN"])
def test_AUTH_12_the_agent_reads_the_open_execution_of_its_branch(env, stored) -> None:
    workflow, execution = unanswered(env)
    rows = env.data.repository.execution_rows
    # As a gateway that stopped in the middle would have left it.
    for ref, row in rows.items():
        rows[ref] = replace(row, state=stored)
    (branch,) = agent_view(env, workflow)["operations"]
    assert (branch["state"], branch[FIELD]) == ("EXECUTING", execution)


@pytest.mark.parametrize("newest_first", [False, True])
def test_AUTH_12_a_failed_booking_is_never_named_as_the_open_one(
    env, newest_first
) -> None:
    workflow, _, _ = env.prepared()
    env.data.service.result = Failure(status="FAILED", code="SLOT_UNAVAILABLE")
    failed = env.execute(workflow).json()
    assert failed["state"] == "FAILED"
    env.data.service.result = Unknown()
    second = env.execute(workflow).json()
    assert second["state"] == "UNKNOWN", second
    rows = env.data.repository.execution_rows
    # The database gives the grant's executions in no fixed order.
    if newest_first:
        env.data.repository.execution_rows = dict(reversed(rows.items()))
    (branch,) = agent_view(env, workflow)["operations"]
    assert branch[FIELD] == second["execution_id"]


def test_AUTH_12_a_settled_or_unsent_branch_has_no_execution(env) -> None:
    workflow, _, _ = env.prepared()
    assert FIELD not in agent_view(env, workflow)["operations"][0]
    assert env.execute(workflow).json()["state"] == "SUCCEEDED"
    assert FIELD not in agent_view(env, workflow)["operations"][0]


def test_AUTH_12_no_citizen_other_agent_or_trace_gets_the_open_execution(env) -> None:
    env.client.app.state.call_repository = MemoryCalls()
    workflow, _ = unanswered(env)
    assert FIELD in agent_view(env, workflow)["operations"][0]
    path = f"/api/v1/workflows/{workflow['workflow_id']}"
    other = env.client.get(path, headers=env.data.agent_headers(other=True))
    assert other.status_code == 404
    for view in citizen_views(env, workflow):
        assert FIELD not in repr(view)
    trace = env.client.get(f"/api/v1/citizen/workflows/{workflow['workflow_id']}/trace")
    assert trace.status_code == 200, trace.text
    assert any(call["name"] == "get_workflow" for call in trace.json()["calls"])
    assert FIELD not in trace.text
