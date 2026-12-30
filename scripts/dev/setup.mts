import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import { dirname, resolve, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair, type JWK } from "jose";
import { issuerIdentity, publicStatusUrl } from "./status-list.mts";
import { venvPython } from "./python-path.mts";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const runnerUrl = "http://agent-runner.svagrant.localhost:3006";
export const digest = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const demoPasswordRule =
  "SVAGRANT_DEMO_PASSWORD must be 8 to 64 characters from A-Z a-z 0-9 . _ -";

export function setupFailure(error: unknown): string {
  return error instanceof Error && error.message === demoPasswordRule
    ? demoPasswordRule
    : "Dev setup failed (existing dev.env requires --force)";
}

export async function readEnv(
  path = resolve(root, ".scratch/dev/dev.env"),
): Promise<NodeJS.ProcessEnv> {
  const result: NodeJS.ProcessEnv = {};
  for (const line of (await readFile(path, "utf8")).split(/\r?\n/)) {
    const match = /^([A-Z][A-Z0-9_]+)=(.*)$/.exec(line);
    if (match) result[match[1]!] = match[2]!;
  }
  return result;
}

export async function setup(
  directory = resolve(root, ".scratch/dev"),
  print: (line: string) => void = console.log,
  force = false,
  clock: () => Date = () => new Date(),
): Promise<Record<string, string>> {
  const demoPassword = process.env.SVAGRANT_DEMO_PASSWORD;
  if (
    demoPassword !== undefined &&
    !/^[A-Za-z0-9._-]{8,64}$/.test(demoPassword)
  )
    throw new Error(demoPasswordRule);
  directory = resolve(directory);
  const local = relative(resolve(root, ".scratch"), directory);
  if (
    !local ||
    local.startsWith(`..${sep}`) ||
    local === ".." ||
    resolve(root, ".scratch", local) !== directory
  )
    throw new Error("Setup requires a private scratch directory");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const envFile = resolve(directory, "dev.env");
  let exists = false;
  try {
    await access(envFile);
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (exists && !force) throw new Error("dev.env already exists; use --force");
  // A new key directory on every forced setup preserves previous artifacts.
  const keys = resolve(directory, "keys", randomUUID());
  await mkdir(keys, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = {};
  env.SVAGRANT_ISSUER_OFFER_SECRET = randomBytes(32).toString("base64url");
  env.SVAGRANT_WALLET_SOURCE_KEY = randomBytes(32).toString("base64url");
  const token = (name: string, prefix: string, hash: string) => {
    const value = prefix + randomBytes(32).toString("base64url");
    env[name] = value;
    env[hash] = digest(value);
  };
  token("SVAGRANT_AGENT_TOKEN", "sga_", "SVAGRANT_AGENT_TOKEN_SHA256");
  token(
    "SVAGRANT_WALLET_SERVICE_TOKEN",
    "sgw_",
    "SVAGRANT_WALLET_SERVICE_TOKEN_SHA256",
  );
  for (const service of ["HOSPITAL", "ATTENDANT"]) {
    token(
      `SVAGRANT_${service}_SERVICE_TOKEN`,
      "sgs_",
      `SVAGRANT_${service}_SERVICE_TOKEN_SHA256`,
    );
    token(
      `SVAGRANT_GATEWAY_${service}_TOKEN`,
      "sgg_",
      `SVAGRANT_${service}_GATEWAY_TOKEN_SHA256`,
    );
  }
  // The hospital desk asks the attendant about a pass with a token of its own.
  token(
    "SVAGRANT_ATTENDANT_CHECK_TOKEN",
    "sgc_",
    "SVAGRANT_ATTENDANT_CHECK_TOKEN_SHA256",
  );
  env.POSTGRES_PASSWORD = randomBytes(24).toString("base64url");
  env.SVAGRANT_DB_PORT = "5432";
  for (const domain of [
    "GATEWAY",
    "ISSUER",
    "WALLET_AUTH",
    "HOSPITAL",
    "ATTENDANT",
  ]) {
    const password = randomBytes(24).toString("base64url");
    const name = domain.toLowerCase();
    env[`DB_PASSWORD_${domain}`] = password;
    env[`DATABASE_URL_${domain}`] =
      `postgresql://${name}_app:${password}@127.0.0.1:5432/svagrant_${name}`;
  }
  env.DATABASE_URL_GATEWAY = env.DATABASE_URL_GATEWAY!.replace(
    "postgresql:",
    "postgresql+psycopg:",
  );
  env.SVAGRANT_MEERA_PASSWORD =
    demoPassword ?? randomBytes(24).toString("base64url");
  env.SVAGRANT_TARA_PASSWORD = randomBytes(24).toString("base64url");
  async function key(
    name: string,
    script?: string,
  ): Promise<{ path: string; publicKey: JWK }> {
    const path = resolve(keys, `${name}.private.jwk.json`);
    if (script) {
      const result = spawnSync(
        process.execPath,
        ["--experimental-strip-types", resolve(root, script), path],
        { cwd: root, stdio: "pipe" },
      );
      if (result.status !== 0) throw new Error(`${name} key generation failed`);
    } else {
      const { privateKey } = await generateKeyPair("ES256", {
        extractable: true,
      });
      await writeFile(
        path,
        JSON.stringify({
          ...(await exportJWK(privateKey)),
          kid: `dev-${name}-${randomUUID()}`,
          alg: "ES256",
          use: "sig",
        }),
        { flag: "wx", mode: 0o600 },
      );
    }
    const jwk = JSON.parse(await readFile(path, "utf8")) as JWK;
    const publicKey: JWK = {
      kty: jwk.kty,
      crv: jwk.crv,
      x: jwk.x,
      y: jwk.y,
      kid: jwk.kid,
      alg: "ES256",
      use: "sig",
    };
    return { path, publicKey };
  }
  const issuer = await key("issuer");
  const gateway = await key("gateway");
  const wallet = await key("wallet-auth", "services/wallet-auth/src/devkey.ts");
  const hospital = await key("hospital", "services/hospital/src/devkey.ts");
  const attendant = await key("attendant");
  const publicFile = async (name: string, value: unknown): Promise<string> => {
    const path = resolve(keys, `${name}.public.jwk.json`);
    await writeFile(path, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    return path;
  };
  env.SVAGRANT_ISSUER_KEY_DIRECTORY = resolve(keys, "issuer");
  await mkdir(env.SVAGRANT_ISSUER_KEY_DIRECTORY, { mode: 0o700 });
  await writeFile(
    resolve(env.SVAGRANT_ISSUER_KEY_DIRECTORY, "issuer-dev.private.jwk.json"),
    await readFile(issuer.path),
    { flag: "wx", mode: 0o600 },
  );
  env.SVAGRANT_ISSUER_PROFILES_FILE = resolve(root, "fixtures/identities.json");
  env.SVAGRANT_GATEWAY_SIGNING_JWK_FILE = gateway.path;
  env.SVAGRANT_GATEWAY_PUBLIC_JWK_FILE = await publicFile(
    "gateway",
    gateway.publicKey,
  );
  env.SVAGRANT_WALLET_AUTH_SIGNING_JWK_FILE = wallet.path;
  env.SVAGRANT_WALLET_AUTH_PUBLIC_JWK = JSON.stringify(wallet.publicKey);
  env.SVAGRANT_HOSPITAL_RECEIPT_JWK_FILE = hospital.path;
  env.SVAGRANT_ISSUER_STATUS_FILE = resolve(keys, "issuer-status.json");
  env.SVAGRANT_HOSPITAL_STATUS_LISTS = JSON.stringify({
    [issuerIdentity]: publicStatusUrl,
  });
  env.SVAGRANT_ATTENDANT_STATUS_LISTS = env.SVAGRANT_HOSPITAL_STATUS_LISTS;
  env.SVAGRANT_HOSPITAL_ISSUER_JWKS_FILE = await publicFile("issuer", {
    [issuerIdentity]: [issuer.publicKey],
  });
  env.SVAGRANT_ATTENDANT_ISSUER_JWKS_FILE =
    env.SVAGRANT_HOSPITAL_ISSUER_JWKS_FILE;
  env.SVAGRANT_HOSPITAL_SUBJECT_KEY_FILE = resolve(
    keys,
    "hospital-subject.key",
  );
  await writeFile(
    env.SVAGRANT_HOSPITAL_SUBJECT_KEY_FILE,
    randomBytes(32).toString("base64url"),
    { flag: "wx", mode: 0o600 },
  );
  env.SVAGRANT_HOSPITAL_POLICY_FILE = resolve(
    root,
    "policies/demo-hospital/book_appointment/1.0.0.yaml",
  );
  env.SVAGRANT_HOSPITAL_VERIFIER_ID = "demo-hospital";
  // Eight slots so repeated story runs on one database still find a free one,
  // on the third day (UTC) after setup runs.
  const today = clock();
  const day = new Date(
    Date.UTC(
      today.getUTCFullYear(),
      today.getUTCMonth(),
      today.getUTCDate() + 3,
    ),
  )
    .toISOString()
    .slice(0, 10);
  env.SVAGRANT_HOSPITAL_SLOTS = [
    "09:00",
    "09:30",
    "10:00",
    "10:30",
    "11:00",
    "11:30",
    "12:00",
    "12:30",
  ]
    .map((time) => `${day}T${time}:00Z`)
    .join(",");
  env.SVAGRANT_HOSPITAL_PORT = "3003";
  env.SVAGRANT_ATTENDANT_RECEIPT_JWK_FILE = attendant.path;
  env.SVAGRANT_ATTENDANT_SUBJECT_KEY_FILE = resolve(
    keys,
    "attendant-subject.key",
  );
  await writeFile(
    env.SVAGRANT_ATTENDANT_SUBJECT_KEY_FILE,
    randomBytes(32).toString("base64url"),
    { flag: "wx", mode: 0o600 },
  );
  env.SVAGRANT_ATTENDANT_POLICY_FILE = resolve(
    root,
    "policies/demo-attendant/issue_attendant_pass/1.0.0.yaml",
  );
  env.SVAGRANT_ATTENDANT_VERIFIER_ID = "demo-attendant";
  env.SVAGRANT_ATTENDANT_PORT = "3004";
  env.SVAGRANT_ISSUER_URL = "http://issuer.svagrant.localhost:3001";
  env.SVAGRANT_GATEWAY_URL = "http://gateway.svagrant.localhost:3000";
  env.SVAGRANT_WALLET_AUTH_URL = "http://wallet.svagrant.localhost:3002";
  env.SVAGRANT_HOSPITAL_URL = "http://hospital.svagrant.localhost:3003";
  env.SVAGRANT_HOSPITAL_PUBLIC_BASE_URL = env.SVAGRANT_HOSPITAL_URL;
  env.SVAGRANT_HOSPITAL_REQUEST_TTL_SECONDS = "300";
  env.SVAGRANT_PAGE_URL = "http://localhost:5173";
  env.SVAGRANT_ATTENDANT_URL = "http://attendant.svagrant.localhost:3004";
  env.SVAGRANT_DEMO_AGENT_URL = "http://agent.svagrant.localhost:3005";
  env.SVAGRANT_RUNNER_URL = runnerUrl;
  env.SVAGRANT_WALLET_GATEWAY_URL = env.SVAGRANT_GATEWAY_URL;
  env.SVAGRANT_HOSPITAL_GATEWAY_RECEIPT_URL = `${env.SVAGRANT_GATEWAY_URL}/api/v1/verifications/receipt`;
  env.SVAGRANT_ATTENDANT_GATEWAY_RECEIPT_URL =
    env.SVAGRANT_HOSPITAL_GATEWAY_RECEIPT_URL;
  env.SVAGRANT_REGISTRY_DIR = resolve(directory, "registry/services");
  env.SVAGRANT_AGENTS_DIR = resolve(directory, "agents");
  const result = spawnSync(
    venvPython(root),
    [resolve(root, "scripts/dev/registry.py")],
    {
      cwd: root,
      input: JSON.stringify({
        directory,
        hospital: hospital.publicKey,
        attendant: attendant.publicKey,
        env,
      }),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  if (result.status !== 0) throw new Error("Dev registry generation failed");
  await writeFile(
    envFile,
    Object.entries(env)
      .map(([name, value]) => `${name}=${value}`)
      .join("\n") + "\n",
    { mode: 0o600, flag: force ? "w" : "wx" },
  );
  for (const name of Object.keys(env)) print(`configured ${name}`);
  return env;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  setup(undefined, console.log, process.argv.includes("--force")).catch(
    (error) => {
      console.error(setupFailure(error));
      process.exitCode = 1;
    },
  );
}
