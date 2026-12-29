import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { readEnv, runnerUrl } from "./setup.mts";
import { childEnvironment } from "./environment.mts";
import { venvPython } from "./python-path.mts";

export function serviceDefinitions(root: string, env: NodeJS.ProcessEnv) {
  return (
    [
      {
        name: "issuer",
        url: env.SVAGRANT_ISSUER_URL!,
        executable: process.execPath,
        args: [".scratch/dev/build/scripts/dev/issuer.mjs"],
      },
      {
        name: "gateway",
        url: env.SVAGRANT_GATEWAY_URL!,
        executable: venvPython(root),
        args: [
          "-m",
          "uvicorn",
          "svagrant_gateway.main:create_app",
          "--factory",
          "--host",
          "localhost",
          "--port",
          new URL(env.SVAGRANT_GATEWAY_URL!).port,
          "--no-access-log",
          // The gateway reads the address header itself, from a named proxy only.
          "--no-proxy-headers",
          "--log-level",
          "error",
        ],
      },
      {
        name: "wallet-auth",
        url: env.SVAGRANT_WALLET_AUTH_URL!,
        executable: process.execPath,
        args: [".scratch/dev/build/services/wallet-auth/src/server.js"],
      },
      {
        name: "hospital",
        url: env.SVAGRANT_HOSPITAL_URL!,
        executable: process.execPath,
        args: [".scratch/dev/build/scripts/dev/hospital.mjs"],
      },
      {
        name: "attendant",
        url: env.SVAGRANT_ATTENDANT_URL!,
        executable: process.execPath,
        args: [".scratch/dev/build/scripts/dev/attendant.mjs"],
      },
    ] as const
  ).map((definition) => ({
    ...definition,
    options: {
      cwd: root,
      env: childEnvironment(definition.name, env),
      stdio: "ignore" as const,
      windowsHide: true,
    },
  }));
}

// Started last: it only talks to services that are already healthy.
export function bridgeDefinition(root: string, env: NodeJS.ProcessEnv) {
  return {
    name: "agent-bridge" as const,
    url: env.SVAGRANT_DEMO_AGENT_URL!,
    executable: process.execPath,
    args: [".scratch/dev/build/scripts/dev/agent-bridge.mjs"],
    options: {
      cwd: root,
      env: childEnvironment("agent-bridge", env),
      stdio: "ignore" as const,
      windowsHide: true,
    },
  };
}

export function runnerDefinition(root: string, env: NodeJS.ProcessEnv) {
  return {
    name: "agent-runner" as const,
    url: env.SVAGRANT_RUNNER_URL!,
    executable: process.execPath,
    args: [".scratch/dev/build/services/agent-runner/src/server.js"],
    options: {
      cwd: root,
      env: childEnvironment("agent-runner", env),
      stdio: "ignore" as const,
      windowsHide: true,
    },
  };
}

// A setup file from before these settings existed is left as it is.
export function withDefaults(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { SVAGRANT_RUNNER_URL: runnerUrl, SVAGRANT_GUESTS: "on", ...env };
}

async function main(): Promise<void> {
  const children: ChildProcess[] = [];
  let stopping = false;
  async function stop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    await Promise.all(
      children.map(async (child) => {
        if (
          child.pid === undefined ||
          child.exitCode !== null ||
          child.signalCode !== null
        )
          return;
        const closed = new Promise<void>((done) =>
          child.once("close", () => done()),
        );
        child.kill();
        await closed;
      }),
    );
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      void stop();
    });

  try {
    const root = process.cwd();
    const env = withDefaults({
      ...process.env,
      ...(await readEnv(resolve(root, ".scratch/dev/dev.env"))),
    });
    const definitions = [
      ...serviceDefinitions(root, env),
      bridgeDefinition(root, env),
      runnerDefinition(root, env),
    ];
    for (const definition of definitions) {
      if (stopping) break;
      const child = spawn(
        definition.executable,
        definition.args,
        definition.options,
      );
      children.push(child);
      let failed = false;
      child.once("error", () => {
        failed = true;
      });
      let healthy = false;
      const deadline = Date.now() + 30000;
      while (
        Date.now() < deadline &&
        !stopping &&
        !failed &&
        child.exitCode === null
      ) {
        try {
          const response = await fetch(new URL("/healthz", definition.url), {
            redirect: "error",
            signal: AbortSignal.timeout(1000),
          });
          const body: unknown = await response.json();
          if (
            response.status === 200 &&
            body !== null &&
            typeof body === "object" &&
            "status" in body &&
            body.status === "ok"
          ) {
            healthy = true;
            break;
          }
        } catch {
          /* Startup is bounded by the deadline and child lifetime. */
        }
        await setTimeout(250);
      }
      if (
        !healthy ||
        failed ||
        child.exitCode !== null ||
        child.signalCode !== null
      )
        throw new Error(`${definition.name} did not become healthy`);
    }
    if (!stopping) {
      const stopped = children.findIndex(
        (child) => child.exitCode !== null || child.signalCode !== null,
      );
      if (stopped !== -1)
        throw new Error(`${definitions[stopped]!.name} did not become healthy`);
      console.log("Development services healthy");
      await Promise.race(
        children.map((child) =>
          child.exitCode !== null || child.signalCode !== null
            ? Promise.resolve()
            : new Promise<void>((done) => child.once("exit", () => done())),
        ),
      );
      if (!stopping) throw new Error("A development service stopped");
    }
  } catch (error) {
    console.error(
      error instanceof Error &&
        /^(issuer|gateway|wallet-auth|hospital|attendant|agent-bridge|agent-runner) did not become healthy$/.test(
          error.message,
        )
        ? error.message
        : "Development startup failed",
    );
    process.exitCode = 1;
  } finally {
    await stop();
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
