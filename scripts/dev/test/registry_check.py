"""Assert that dev setup changes only the expressly permitted registry fields."""

import json
import sys
from pathlib import Path

import yaml

directory = Path(sys.argv[1])
keys = next((directory / "keys").iterdir())
for source in Path("registry/services").glob("*.yaml"):
    reviewed = yaml.safe_load(source.read_text(encoding="utf-8"))
    dev = yaml.safe_load(
        (directory / "registry/services" / source.name).read_text(encoding="utf-8")
    )
    assert '"d":' not in json.dumps(dev)
    name = "hospital" if source.stem == "demo-hospital" else "attendant"
    private = json.loads((keys / f"{name}.private.jwk.json").read_text())
    assert dev["receipt_public_jwk"] == {
        field: private[field] for field in ("kty", "crv", "x", "y", "kid", "alg", "use")
    }
    for field in (
        "trusted_origin",
        "verification_endpoint",
        "execution_endpoint",
        "status_endpoint",
        "allowed_callbacks",
        "receipt_public_jwk",
    ):
        reviewed.pop(field)
        dev.pop(field)
    # The input form moves with the origin; only the reviewed path may stay.
    if "private_input_url" in reviewed:
        assert dev.pop("private_input_url").endswith("/intents")
        reviewed.pop("private_input_url")
    assert dev == reviewed
