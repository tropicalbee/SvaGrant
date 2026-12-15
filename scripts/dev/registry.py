"""Write private development copies; never change reviewed registry files."""

import base64
import hashlib
import json
import sys
from pathlib import Path

import yaml
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

# The gateway is a uv virtual project (no build-system), so CI never installs it;
# use its source the way pytest's `pythonpath = ["src"]` does.
GATEWAY_SRC = Path(__file__).resolve().parents[2] / "python" / "gateway" / "src"


def certificate_fingerprint(jwk: dict[str, str]) -> str:
    x = base64.urlsafe_b64decode(jwk["x"] + "=" * (-len(jwk["x"]) % 4))
    y = base64.urlsafe_b64decode(jwk["y"] + "=" * (-len(jwk["y"]) % 4))
    key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b"\x04" + x + y)
    der = key.public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return hashlib.sha256(der).hexdigest()


def main() -> None:
    sys.path.insert(0, str(GATEWAY_SRC))
    data = json.load(sys.stdin)
    destination = Path(data["directory"]) / "registry" / "services"
    destination.mkdir(parents=True, exist_ok=True)
    for source in Path("registry/services").glob("*.yaml"):
        record = yaml.safe_load(source.read_text(encoding="utf-8"))
        hospital = record["service_id"] == "demo-hospital"
        origin = (
            "http://hospital.svagrant.localhost:3003"
            if hospital
            else "http://attendant.svagrant.localhost:3004"
        )
        record["trusted_origin"] = origin
        # The form lives on the service origin; the registry model checks they match.
        if record.get("private_input_url") is not None:
            record["private_input_url"] = origin + "/intents"
        for field, path in (
            ("verification_endpoint", "/verifications/challenges"),
            ("execution_endpoint", "/operations/execute"),
            ("status_endpoint", "/operations/status"),
        ):
            record[field] = origin + path
        record["allowed_callbacks"] = [
            data["env"]["SVAGRANT_HOSPITAL_GATEWAY_RECEIPT_URL"]
        ]
        record["receipt_public_jwk"] = data["hospital" if hospital else "attendant"]
        record["certificate_fingerprint"] = certificate_fingerprint(
            record["receipt_public_jwk"]
        )
        from svagrant_gateway.registry.models import ServiceRecord

        ServiceRecord.model_validate(record)
        (destination / source.name).write_text(
            yaml.safe_dump(record, sort_keys=False), encoding="utf-8"
        )


if __name__ == "__main__":
    main()
