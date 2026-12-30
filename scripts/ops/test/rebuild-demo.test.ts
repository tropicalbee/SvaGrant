import { expect, test } from "vitest";

import { rebuildDemo, type DemoClient } from "../rebuild-demo.mts";

const env = {
  SVAGRANT_DEMO: "1",
  DATABASE_URL_GATEWAY: "postgresql+psycopg://a:b@127.0.0.1/gateway_demo",
  DATABASE_URL_WALLET_AUTH: "postgresql://a:b@127.0.0.1/wallet_demo",
  DATABASE_URL_HOSPITAL: "postgresql://a:b@127.0.0.1/hospital_demo",
  DATABASE_URL_ATTENDANT: "postgresql://a:b@127.0.0.1/attendant_demo",
};

function fake(serverName?: (database: string) => string) {
  const queries: string[] = [];
  const opened: string[] = [];
  let ended = 0;
  const client = (connectionString: string): DemoClient => {
    const database = new URL(connectionString).pathname.slice(1);
    opened.push(connectionString);
    return {
      connect: () => Promise.resolve(),
      query(sql) {
        queries.push(`${database}: ${sql}`);
        return Promise.resolve({
          rows: sql.includes("current_database")
            ? [{ name: serverName ? serverName(database) : database }]
            : sql.includes("pg_tables")
              ? [
                  { tablename: "one" },
                  { tablename: "alembic_version" },
                  { tablename: 'tw"o' },
                ]
              : [],
        });
      },
      end: () => Promise.resolve(ended++),
    };
  };
  const emptied = () => queries.filter((query) => query.includes("TRUNCATE"));
  return { client, queries, opened, emptied, ended: () => ended };
}

test("empties every demo database when all three guards pass", async () => {
  const h = fake();
  await rebuildDemo(["--yes"], env, h.client);
  expect(h.emptied()).toEqual(
    ["gateway_demo", "wallet_demo", "hospital_demo", "attendant_demo"].map(
      (name) => `${name}: TRUNCATE TABLE "one", "tw""o" CASCADE`,
    ),
  );
  expect(h.opened[0]).toMatch(/^postgresql:/);
  expect(h.ended()).toBe(4);
  // The gateway's migrations would otherwise try to create the tables again.
  expect(h.emptied().join()).not.toContain("alembic_version");
});

test.each([
  ["without --yes", [], env],
  ["without SVAGRANT_DEMO", ["--yes"], { ...env, SVAGRANT_DEMO: undefined }],
  ["with SVAGRANT_DEMO=true", ["--yes"], { ...env, SVAGRANT_DEMO: "true" }],
  [
    "when one database is not a demo one",
    ["--yes"],
    { ...env, DATABASE_URL_HOSPITAL: "postgresql://a:b@h/svagrant_hospital" },
  ],
  [
    "when a query string could rename the database",
    ["--yes"],
    {
      ...env,
      DATABASE_URL_HOSPITAL: "postgresql://a:b@h/x_demo?database=real",
    },
  ],
  [
    "when a setting is missing",
    ["--yes"],
    { ...env, DATABASE_URL_ATTENDANT: undefined },
  ],
])("refuses %s and opens nothing", async (_name, args, settings) => {
  const h = fake();
  await expect(rebuildDemo(args, settings, h.client)).rejects.toThrow(
    "Refused: ",
  );
  expect(h.opened).toEqual([]);
});

test("refuses before emptying anything when a server names another database", async () => {
  const h = fake((name) => (name === "attendant_demo" ? "attendant" : name));
  await expect(rebuildDemo(["--yes"], env, h.client)).rejects.toThrow(
    "Refused: ",
  );
  expect(h.emptied()).toEqual([]);
  expect(h.ended()).toBe(4);
});
