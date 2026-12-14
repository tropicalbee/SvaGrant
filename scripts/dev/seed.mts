import { readFile, mkdir, writeFile, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  spawnSync,
  type SpawnSyncOptionsWithBufferEncoding,
  type SpawnSyncReturns,
} from "node:child_process";
import pg from "pg";
import { createPgRepository } from "../../services/wallet-auth/src/repository.js";
import { seedAccount } from "../../services/wallet-auth/src/seed.js";
import { readEnv, digest } from "./setup.mts";
import { childEnvironment } from "./environment.mts";

export function seedGateway(
  root: string,
  env: NodeJS.ProcessEnv,
  input: { account_ref: string; principal_ref: string },
  run: (
    command: string,
    args: string[],
    options: SpawnSyncOptionsWithBufferEncoding,
  ) => SpawnSyncReturns<Buffer> = spawnSync,
) {
  return run(
    resolve(root, ".venv/Scripts/python.exe"),
    [resolve(root, "scripts/dev/seed-gateway.py")],
    {
      env: childEnvironment("gateway-seed", env),
      input: JSON.stringify(input),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
}

async function main(): Promise<void> {
  try {
    const root = process.cwd();
    const env = {
      ...process.env,
      ...(await readEnv(resolve(root, ".scratch/dev/dev.env"))),
    };
    const pool = new pg.Pool({
      connectionString: env.DATABASE_URL_WALLET_AUTH,
    });
    try {
      const repository = createPgRepository(pool);
      await repository.migrate();
      const account =
        (await repository.findAccount("meera")) ??
        (await seedAccount(repository, "meera", env.SVAGRANT_MEERA_PASSWORD!));
      const source = await readFile(
        resolve(root, "registry/agents/demo-agent.yaml"),
        "utf8",
      );
      const principal = /^principal_ref: ([a-f0-9-]+)$/m.exec(source)?.[1];
      if (
        !principal ||
        !env.SVAGRANT_AGENT_TOKEN ||
        !env.SVAGRANT_AGENTS_DIR ||
        !env.SVAGRANT_TARA_PASSWORD
      )
        throw new Error();
      // Tara is her own person: her own wallet account, gateway user and subject.
      const tara =
        (await repository.findAccount("tara")) ??
        (await seedAccount(repository, "tara", env.SVAGRANT_TARA_PASSWORD));
      const subjects: Record<"subject_ref" | "tara_subject_ref", string> = {
        subject_ref: "",
        tara_subject_ref: "",
      };
      for (const [name, ref] of [
        ["subject_ref", account.id],
        ["tara_subject_ref", tara.id],
      ] as const) {
        const gateway = seedGateway(root, env, {
          account_ref: ref,
          principal_ref: principal,
        });
        if (gateway.status !== 0) throw new Error();
        subjects[name] = (
          JSON.parse(gateway.stdout.toString()) as { subject_ref: string }
        ).subject_ref;
      }
      const result = subjects;
      await mkdir(env.SVAGRANT_AGENTS_DIR, { recursive: true, mode: 0o700 });
      async function writeOnce(path: string, body: string): Promise<void> {
        try {
          await access(path);
          if ((await readFile(path, "utf8")) !== body)
            throw new Error("Dev seed differs; use a fresh setup and database");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          await writeFile(path, body, { flag: "wx", mode: 0o600 });
        }
      }
      await writeOnce(
        resolve(env.SVAGRANT_AGENTS_DIR, "demo-agent.yaml"),
        source.replace(
          /credential_sha256:.*$/m,
          `credential_sha256: "${digest(env.SVAGRANT_AGENT_TOKEN)}"`,
        ),
      );
      await writeOnce(
        resolve(root, ".scratch/dev/seed.json"),
        JSON.stringify(result),
      );
      console.log("Development seed ready");
    } finally {
      await pool.end();
    }
  } catch {
    console.error(
      "Development seed failed; check migrations and private dev configuration",
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
