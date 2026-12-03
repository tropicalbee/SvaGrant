from fastapi.testclient import TestClient

from svagrant_gateway.main import app


def test_gateway_health() -> None:
    with TestClient(app) as client:
        response = client.get("/healthz")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
