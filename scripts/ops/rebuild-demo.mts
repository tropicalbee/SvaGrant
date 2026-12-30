// Empties the demo databases. Only the user runs this:
//   SVAGRANT_DEMO=1 node --experimental-strip-types scripts/ops/rebuild-demo.mts --yes
// with the four DATABASE_URL_* settings naming databases that end in _demo.
// Seeded accounts go too, so seed again afterwards.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const settings = [
  "DATABASE_URL_GATEWAY",
  "DATABASE_URL_WALLET_AUTH",
  "DATABASE_URL_HOSPITAL",
  "DATABASE_URL_ATTENDANT",
];

export interface DemoClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<{ rows: Record<string, string>[] }>;
  end(): Promise<unknown>;
}

const demo = (name: string | undefined) => Boolean(name?.endsWith("_demo"));

export async function rebuildDemo(
  args: string[],
  env: NodeJS.ProcessEnv,
  client: (connectionString: string) => DemoClient,
): Promise<void> {
  if (!args.includes("--yes")) throw new Error("Refused: pass --yes");
  if (env.SVAGRANT_DEMO !== "1")
    throw new Error("Refused: SVAGRANT_DEMO is not 1");
  // Every address is checked before anything is opened. Messages name the
  // setting, never its value.
  const urls = settings.map((name) => {
    const value = env[name]?.replace(/^postgresql\+psycopg:/, "postgresql:");
    const url = value && URL.canParse(value) ? new URL(value) : undefined;
    if (!url || url.search || !demo(url.pathname.slice(1)))
      throw new Error(`Refused: ${name} is not a database ending in _demo`);
    return url.href;
  });
  const open: DemoClient[] = [];
  try {
    for (const url of urls) {
      const next = client(url);
      await next.connect();
      open.push(next);
      // The server's own answer, before any database is emptied.
      const { rows } = await next.query("SELECT current_database() AS name");
      if (!demo(rows[0]?.name))
        throw new Error("Refused: connected to a database not ending in _demo");
    }
    for (const database of open) {
      const { rows } = await database.query(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
      );
      const tables = rows
        // The migration history stays: an empty one makes the next gateway
        // migration create tables that exist.
        .filter((row) => row.tablename !== "alembic_version")
        .map((row) => `"${row.tablename!.replaceAll('"', '""')}"`)
        .join(", ");
      if (!tables) continue;
      await database.query(`TRUNCATE TABLE ${tables} CASCADE`);
    }
  } finally {
    await Promise.all(open.map((database) => database.end()));
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  // Loaded only here, so the guards can be tested without a database driver.
  const { default: pg } = await import("pg");
  rebuildDemo(
    process.argv.slice(2),
    process.env,
    (connectionString) => new pg.Client({ connectionString }),
  ).catch((error: unknown) => {
    console.error(
      error instanceof Error && error.message.startsWith("Refused: ")
        ? error.message
        : "Rebuild failed",
    );
    process.exitCode = 1;
  });
}
