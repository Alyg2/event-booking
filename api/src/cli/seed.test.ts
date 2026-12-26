import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../migrate.js";
import { DEMO_EVENT_COUNT } from "../seed.js";
import { dropDatabase, recreateDatabase } from "../testing/databases.js";

const apiDir = fileURLToPath(new URL("../..", import.meta.url));
const DB_NAME = "event_booking_seed_cli_test";

afterEach(async () => {
  await dropDatabase(DB_NAME);
});

// Runs the real command as a separate process, the way the nightly workflow does.
function run(script: "seed" | "reset-demo", env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", `src/cli/${script}.ts`], { cwd: apiDir, env });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("exit", (code) => resolve({ code, output }));
  });
}

async function migratedDatabase(): Promise<string> {
  const url = await recreateDatabase(DB_NAME);
  await migrate(url, MIGRATIONS_DIR);
  return url;
}

async function countEvents(url: string): Promise<{ events: number; users: number }> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ events: number; users: number }>(
      "SELECT (SELECT count(*)::integer FROM events) AS events, (SELECT count(*)::integer FROM users) AS users",
    );
    return rows[0]!;
  } finally {
    await client.end();
  }
}

describe("npm run seed / npm run reset-demo", () => {
  it("seed adds the demo data against DATABASE_URL, and a second run changes nothing", async () => {
    const url = await migratedDatabase();
    const env = { ...process.env, DATABASE_URL: url };

    const first = await run("seed", env);
    const counts = await countEvents(url);
    const second = await run("seed", env);

    expect(first.code).toBe(0);
    expect(first.output).toContain("demo data seeded");
    expect(second.code).toBe(0);
    expect(counts.events).toBe(DEMO_EVENT_COUNT);
    expect(await countEvents(url)).toEqual(counts);
  }, 30_000);

  it("reset-demo empties the tables and seeds", async () => {
    const url = await migratedDatabase();
    const env = { ...process.env, DATABASE_URL: url };
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query("INSERT INTO users (email, password_hash, display_name) VALUES ('spam@example.com', 'x', 'Spam')");
    await client.end();

    const { code, output } = await run("reset-demo", env);

    expect(code).toBe(0);
    expect(output).toContain("demo data reset");
    const counts = await countEvents(url);
    expect(counts.events).toBe(DEMO_EVENT_COUNT);
    // 2 organizers + the demo attendee + 8 seeded attendees; the spam user is gone.
    expect(counts.users).toBe(11);
  }, 30_000);

  it("exits with code 1 when the tables don't exist (migrations not run)", async () => {
    const url = await recreateDatabase(DB_NAME);

    const { code, output } = await run("reset-demo", { ...process.env, DATABASE_URL: url });

    expect(code).toBe(1);
    expect(output).toContain("failed");
  }, 30_000);

  it("exits with code 1 when DATABASE_URL is missing", async () => {
    const env = { ...process.env };
    delete env.DATABASE_URL;

    for (const script of ["seed", "reset-demo"] as const) {
      const { code, output } = await run(script, env);
      expect(code).toBe(1);
      expect(output).toContain("DATABASE_URL");
    }
  }, 30_000);
});
