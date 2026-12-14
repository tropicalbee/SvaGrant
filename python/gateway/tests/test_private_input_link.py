"""PRIV-05: the agent receives only static reviewed service metadata."""

from dataclasses import replace
from uuid import UUID, uuid4

import pytest
from pydantic import ValidationError
from test_execution import env as env

from svagrant_gateway.registry import Registry
from svagrant_gateway.registry.models import ServiceRecord

URL = "http://hospital.svagrant.localhost/input"


def configure(flow, url=URL):
    registry = flow.client.app.state.registry
    records = {
        s.service_id: registry.private(s.service_id) for s in registry.public_list()
    }
    value = records["demo-hospital"].model_dump()
    value["private_input_url"] = url
    records["demo-hospital"] = ServiceRecord.model_validate(value)
    flow.client.app.state.registry = Registry(records)


def link(flow, workflow, *, headers=None, operation="book_appointment"):
    return flow.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}/private-input-link",
        params={"operation": operation},
        headers=headers or flow.data.agent_headers(),
    )


def test_PRIV_05_link_static_and_does_not_change_branch(env):
    flow = env
    data = flow.data
    workflow = flow.active_workflow()
    configure(flow)
    before = dict(data.repository.operations)
    response = link(flow, workflow)
    assert response.status_code == 200, response.text
    assert response.json() == {
        "workflow_id": workflow["workflow_id"],
        "operation": "book_appointment",
        "input_url": URL,
    }
    assert data.repository.operations == before
    assert data.repository.intents == {}


def test_AUTH_10_link_requires_active_delegation_and_config(env):
    flow = env
    data = flow.data
    configure(flow, None)
    workflow = flow.active_workflow()
    assert link(flow, workflow).status_code == 404
    configure(flow)
    for ref, grant in data.repository.grants.items():
        data.repository.grants[ref] = replace(grant, state="PROPOSED")
    response = link(flow, workflow)
    assert response.json()["error"]["code"] == "GRANT_REQUIRED"
    assert link(flow, workflow, operation="issue_attendant_pass").status_code == 404


def test_AUTH_01_link_other_agent_matches_unknown(env):
    flow = env
    data = flow.data
    workflow = flow.active_workflow()
    configure(flow)
    ref = UUID(workflow["workflow_id"])
    data.repository.workflows[ref] = replace(
        data.repository.workflows[ref], agent_ref=uuid4()
    )
    response = link(flow, workflow)
    unknown = link(flow, {"workflow_id": str(uuid4())})
    assert response.status_code == unknown.status_code == 404
    assert response.json() == unknown.json()


@pytest.mark.parametrize(
    "url",
    [
        URL + "?x=TEST_PRIVATE_VALUE",
        URL + "#fragment",
        "https://user@hospital.svagrant.localhost/input",
        "https://foreign.test/input",
        "http://hospital.test/input",
    ],
)
def test_PRIV_05_link_invalid_registry_configuration_refused(env, url):
    flow = env
    with pytest.raises(ValidationError):
        configure(flow, url)


@pytest.mark.parametrize("kind", ["wallet", "citizen"])
def test_AUTH_10_link_agent_context_only(env, kind):
    flow = env
    data = flow.data
    workflow = flow.active_workflow()
    assert (
        link(
            flow,
            workflow,
            headers=data.wallet_headers if kind == "wallet" else flow.owner_headers,
        ).status_code
        == 401
    )
