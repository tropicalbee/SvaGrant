"""Read-only chain check: `python -m svagrant_gateway.audit.verify`.

Prints `OK <count> <head_sha256>` and exits 0, or `FAIL <chain_seq> <id> <REASON>`
and exits 1. It takes no flags and never writes. If it cannot read the database it
exits 2 with one fixed line on stderr.
"""

import os
import sys

from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from . import chain


def main() -> int:
    url = os.environ.get("DATABASE_URL_GATEWAY")
    if not url:
        sys.stderr.write("ERROR audit verify could not read the database\n")
        return 2
    try:
        engine = create_engine(url, hide_parameters=True)
        try:
            with Session(engine) as session:
                result = chain.verify(session)
        finally:
            engine.dispose()
    except Exception:
        sys.stderr.write("ERROR audit verify could not read the database\n")
        return 2
    if result.ok:
        sys.stdout.write(f"OK {result.count} {result.head}\n")
        return 0
    sys.stdout.write(f"FAIL {result.chain_seq} {result.id} {result.reason}\n")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
