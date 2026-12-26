import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { dropDatabase, recreateDatabase } from "../testing/databases.js";

const apiDir = fileURLToPath(new URL("../..", import.meta.url));
const DB_NAME = "event_booking_cli_test";

afterEach(async () => {
  await dropDatabase(DB_NAME);
});

// Runs the real command as a separate process, the way CI and deploy do.
function runMigrate(env: NodeJS.ProcessEnv, folder?: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli/migrate.ts", ...(folder ? [folder] : [])], { cwd: apiDir, env });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("exit", (code) => resolve({ code, output }));
  });
}

describe("npm run migrate", () => {
  it("applies pending files against DATABASE_URL, then is a no-op", async () => {
    const databaseUrl = await recreateDatabase(DB_NAME);
    const folder = await mkdtemp(join(tmpdir(), "migrations-"));
    await writeFile(join(folder, "0001_create_widgets.sql"), "CREATE TABLE widgets (id int);");
    const env = { ...process.env, DATABASE_URL: databaseUrl };

    const first = await runMigrate(env, folder);
    const second = await runMigrate(env, folder);

    expect(first.code).toBe(0);
    expect(first.output).toContain("0001_create_widgets.sql");
    expect(second.code).toBe(0);
    expect(second.output).toContain("no pending migrations");
  }, 20_000);

  it("exits with code 1 and names the file when a migration fails", async () => {
    const databaseUrl = await recreateDatabase(DB_NAME);
    const folder = await mkdtemp(join(tmpdir(), "migrations-"));
    await writeFile(join(folder, "0001_broken.sql"), "SELECT * FROM no_such_table;");

    const { code, output } = await runMigrate({ ...process.env, DATABASE_URL: databaseUrl }, folder);

    expect(code).toBe(1);
    expect(output).toContain("0001_broken.sql");
  }, 20_000);

  it("exits with code 1 when DATABASE_URL is missing", async () => {
    const env = { ...process.env };
    delete env.DATABASE_URL;

    const { code, output } = await runMigrate(env);

    expect(code).toBe(1);
    expect(output).toContain("DATABASE_URL");
  }, 20_000);
});
