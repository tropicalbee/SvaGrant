"""Local runner; opaque subject input is required before any external call."""

import argparse
import json
import os
import sys
from pathlib import Path
from uuid import UUID, uuid4

from .config import ConfigurationError, load_providers, number
from .providers.openai_compatible import OpenAICompatible
from .providers.scripted import DemoScriptedProvider
from .runner import Agent, Transcript
from .tools import JOBS, OPERATION, Gateway


def environment(root: Path) -> dict[str, str]:
    result = {}
    path = root / ".env"
    if path.is_file():
        for line in path.read_text(encoding="utf-8").splitlines():
            name, separator, value = line.partition("=")
            name = name.strip()
            if separator and (
                name.startswith(("LLM_", "SVAGRANT_AGENT_"))
                or name == "SVAGRANT_GATEWAY_URL"
            ):
                result[name] = value.strip().strip("\"'")
    inherited = {
        name: value
        for name, value in os.environ.items()
        if name.startswith(("LLM_", "SVAGRANT_AGENT_"))
        or name == "SVAGRANT_GATEWAY_URL"
    }
    return {**result, **inherited}


def emit(event: dict[str, object]) -> None:
    print(json.dumps(event), flush=True)


def main(argv: list[str] | None = None) -> int:
    root = Path(__file__).resolve().parents[4]
    gateway = None
    provider = None
    transcript = None
    # Read before parsing so that a parse failure is still reported as JSON.
    events = "--events" in (sys.argv[1:] if argv is None else argv)
    try:
        parser = argparse.ArgumentParser(exit_on_error=False)
        parser.add_argument("--subject-ref")
        parser.add_argument("--workflow")
        parser.add_argument("--events", action="store_true")
        args, unknown = parser.parse_known_args(argv)
        if unknown:
            raise ConfigurationError()
        env = environment(root)
        subject = UUID(args.subject_ref or env.get("SVAGRANT_AGENT_SUBJECT_REF", ""))
        named = args.workflow or env.get("SVAGRANT_AGENT_WORKFLOW_ID")
        workflow = UUID(named) if named else None
        job = env.get("SVAGRANT_AGENT_PURPOSE") or OPERATION
        # A pass is only ever added to a visit that exists.
        if job not in JOBS or (job != OPERATION and workflow is None):
            raise ConfigurationError()
        timeout = number(
            env.get("SVAGRANT_AGENT_HUMAN_TIMEOUT_SECONDS") or "300", positive=True
        )
        gateway = Gateway(
            env.get("SVAGRANT_GATEWAY_URL", ""),
            env.get("SVAGRANT_AGENT_TOKEN", ""),
            subject,
            jobs=(job,),
        )
        selection = env.get("SVAGRANT_AGENT_PROVIDER", "")
        if selection == "scripted":
            provider = DemoScriptedProvider(job)
        elif selection in {"", "openai_compatible"}:
            provider = OpenAICompatible(load_providers(env))
        else:
            raise ConfigurationError()
        transcript = Transcript(root / ".scratch/agent-runs" / f"{uuid4()}.jsonl")
        state = Agent(
            provider,
            gateway,
            transcript=transcript,
            human_timeout=timeout,
            events=emit if events else None,
            job=job,
        ).run(workflow)
        if events:
            emit({"type": "end", "result": state})
        else:
            print(state)
        return 0 if state in {"SUCCEEDED", "WAITING_FOR_HUMAN"} else 1
    except (ValueError, OSError, argparse.ArgumentError):
        if events:
            emit({"type": "end", "result": "FAILED_RUNTIME"})
        else:
            print("Agent configuration or runtime failed")
        return 1
    finally:
        if gateway is not None:
            gateway.close()
        if isinstance(provider, OpenAICompatible):
            provider.close()
        if transcript is not None:
            transcript.close()


if __name__ == "__main__":
    raise SystemExit(main())
