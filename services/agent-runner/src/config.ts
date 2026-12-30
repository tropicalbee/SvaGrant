import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { JWK } from "jose";

import type { RunnerOptions } from "./app.js";

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number) {
  const value = Number(env[name]?.trim() || fallback);
  if (!Number.isInteger(value) || value < 1)
    throw new Error(`Invalid setting ${name}`);
  return value;
}

// The agent sees only these, so no other service's secret reaches it.
function agentEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const runtime = new Set(["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"]);
  const provider = env.SVAGRANT_AGENT_PROVIDER || "scripted";
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(
        ([name]) =>
          runtime.has(name.toUpperCase()) ||
          name === "SVAGRANT_GATEWAY_URL" ||
          name === "SVAGRANT_AGENT_TOKEN" ||
          // Model keys go only when a model is selected.
          (provider === "openai_compatible" && name.startsWith("LLM_")),
      ),
    ),
    SVAGRANT_AGENT_PROVIDER: provider,
    // A run that only waits for a person holds one of few slots. The page starts
    // another run when the person is done.
    SVAGRANT_AGENT_HUMAN_TIMEOUT_SECONDS: "90",
  };
}

export async function loadRunnerConfig(
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<RunnerOptions> {
  const setting = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Missing runner setting ${name}`);
    return value;
  };
  const agentToken = setting("SVAGRANT_AGENT_TOKEN");
  if (!/^sga_[A-Za-z0-9_-]{43}$/.test(agentToken))
    throw new Error("Invalid runner agent token");
  let gatewayPublicJwk: JWK;
  try {
    gatewayPublicJwk = JSON.parse(
      await readFile(setting("SVAGRANT_GATEWAY_PUBLIC_JWK_FILE"), "utf8"),
    ) as JWK;
    if (gatewayPublicJwk.kty !== "EC" || gatewayPublicJwk.d !== undefined)
      throw new Error("shape");
  } catch {
    throw new Error("Invalid gateway public key");
  }
  return {
    gatewayPublicJwk,
    gatewayUrl: setting("SVAGRANT_GATEWAY_URL"),
    agentToken,
    python:
      env.SVAGRANT_AGENT_PYTHON?.trim() ||
      resolve(
        cwd,
        process.platform === "win32"
          ? ".venv/Scripts/python.exe"
          : ".venv/bin/python",
      ),
    cwd,
    agentEnv: {
      ...agentEnvironment(env),
      PYTHONPATH:
        env.SVAGRANT_AGENT_PYTHONPATH?.trim() ||
        resolve(cwd, "python/agent/src"),
    },
    runLimit: positive(env, "SVAGRANT_RUN_LIMIT", 4),
    runsPerDay: positive(env, "SVAGRANT_RUNS_PER_DAY", 2000),
  };
}
