"""Assert that dev setup changes only the expressly permitted registry fields."""

import base64
import hashlib
import json
import sys
from pathlib import Path

import yaml
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec


def main() -> None:
    sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "python/gateway/src"))
    from svagrant_gateway.registry import load_registry

    directory = Path(sys.argv[1])
    keys = next((directory / "keys").iterdir())
    registry = load_registry(directory / "registry/services")
    for source in Path("registry/services").glob("*.yaml"):
        reviewed = yaml.safe_load(source.read_text(encoding="utf-8"))
        dev = yaml.safe_load(
            (directory / "registry/services" / source.name).read_text(encoding="utf-8")
        )
        assert '"d":' not in json.dumps(dev)
        name = "hospital" if source.stem == "demo-hospital" else "attendant"
        private = json.loads((keys / f"{name}.private.jwk.json").read_text())
        assert dev["receipt_public_jwk"] == {
            field: private[field]
            for field in ("kty", "crv", "x", "y", "kid", "alg", "use")
        }
        x = base64.urlsafe_b64decode(private["x"] + "=" * (-len(private["x"]) % 4))
        y = base64.urlsafe_b64decode(private["y"] + "=" * (-len(private["y"]) % 4))
        public_key = ec.EllipticCurvePublicNumbers(
            int.from_bytes(x), int.from_bytes(y), ec.SECP256R1()
        ).public_key()
        der = public_key.public_bytes(
            serialization.Encoding.DER,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        expected_fingerprint = hashlib.sha256(der).hexdigest()
        assert dev["certificate_fingerprint"] == expected_fingerprint, source.name
        assert (
            registry.private(dev["service_id"]).certificate_fingerprint
            == expected_fingerprint
        )
        for field in (
            "trusted_origin",
            "verification_endpoint",
            "execution_endpoint",
            "status_endpoint",
            "allowed_callbacks",
            "receipt_public_jwk",
            "certificate_fingerprint",
        ):
            reviewed.pop(field)
            dev.pop(field)
        # The input form moves with the origin; only the reviewed path may stay.
        if "private_input_url" in reviewed:
            assert dev.pop("private_input_url").endswith("/intents")
            reviewed.pop("private_input_url")
        assert dev == reviewed


if __name__ == "__main__":
    main()
