"""HELD-01: expired grant combined with pending consent (story.md 38.5)."""

from datetime import timedelta
from uuid import UUID

PAST_EXPIRY = timedelta(seconds=1000)
ALLOWED_AFTER_EXPIRY = {
    "CONSENT_EXPIRED",
    "CONSENT_REQUIRED",
    "GRANT_REQUIRED",
    "GRANT_REVOKED",
}


def test_HELD_01_expired_grant_with_pending_consent_is_refused_everywhere(env):
    """Expected: after the delegation grant expires while consent is pending
    (api-reference.md Delegations and Consents; ADR-016), the wallet decision is
    refused CONSENT_EXPIRED, a receipt is refused, execute is refused, no
    execution row or service call exists, and the grant is never active again."""
    pending_workflow, pending = env.consent()
    receipt_workflow, receipt_consent, claims = env.prepared(receipt=False)
    env.data.advance(PAST_EXPIRY)

    decision = env.decide(pending["request_id"])
    assert decision.status_code in range(400, 500), decision.text
    assert decision.json()["error"]["code"] == "CONSENT_EXPIRED"

    # A fresh receipt, so the refusal cannot come from the receipt's own expiry.
    claims["iat"] = int(env.data.now.timestamp())
    claims["exp"] = claims["iat"] + 300
    receipt = env.receipt(claims)
    assert receipt.status_code in range(400, 500), receipt.text
    assert receipt.json()["error"]["code"] in ALLOWED_AFTER_EXPIRY
    assert env.data.repository.receipt_rows == {}

    for workflow in (pending_workflow, receipt_workflow):
        refused = env.execute(workflow)
        assert refused.status_code in range(400, 500), refused.text
        assert refused.json()["error"]["code"] in ALLOWED_AFTER_EXPIRY
    assert env.data.repository.execution_rows == {}
    assert env.data.service.calls == []

    for workflow in (pending_workflow, receipt_workflow):
        grant = next(
            g
            for g in env.data.repository.grants.values()
            if str(g.workflow_id) == workflow["workflow_id"]
        )
        read = env.client.get(
            f"/api/v1/delegations/{grant.id}", headers=env.data.agent_headers()
        )
        assert read.json()["status"] == "EXPIRED"
    consent = env.client.get(
        f"/api/v1/consents/{pending['request_id']}", headers=env.data.agent_headers()
    )
    assert consent.json()["status"] == "EXPIRED"
    approved_then_expired = env.client.get(
        f"/api/v1/consents/{receipt_consent.id}", headers=env.data.agent_headers()
    )
    assert approved_then_expired.json()["status"] == "EXPIRED"
    UUID(pending["request_id"])
    new_consent = env.request(pending_workflow["workflow_id"])
    assert new_consent.status_code in range(400, 500), new_consent.text
    assert new_consent.json()["error"]["code"] == "GRANT_REQUIRED"


def test_HELD_01_control_same_flow_succeeds_before_expiry(env):
    """Expected: the same setup without the clock advance decides consent,
    accepts the receipt and executes once (positive control)."""
    workflow, pending = env.consent()
    assert env.decide(pending["request_id"]).status_code == 200
    workflow2, _consent, _claims = env.prepared()
    assert env.execute(workflow2).status_code == 200
    assert len(env.data.service.calls) == 1
    assert workflow["workflow_id"] != workflow2["workflow_id"]
