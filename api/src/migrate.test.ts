import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "./migrate.js";
import { dropDatabase, recreateDatabase } from "./testing/databases.js";

// The runner's own tests use a throwaway database, so their fake migrations
// never mix with the real schema_migrations in event_booking_test.
const DB_NAME = "event_booking_migrations_test";
let databaseUrl: string;

beforeEach(async () => {
  databaseUrl = await recreateDatabase(DB_NAME);
});

afterEach(async () => {
  await dropDatabase(DB_NAME);
});

// Write fake migration files to a fresh temporary folder.
async function writeMigrations(files: Record<string, string>): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "migrations-"));
  for (const [name, sql] of Object.entries(files)) {
    await writeFile(join(folder, name), sql);
  }
  return folder;
}

async function rows<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return (await client.query<T>(sql)).rows;
  } finally {
    await client.end();
  }
}

const widgets = {
  "0001_create_widgets.sql": "CREATE TABLE widgets (id serial PRIMARY KEY, name text NOT NULL);",
  "0002_add_widget.sql": "INSERT INTO widgets (name) VALUES ('first');",
};

describe("migrate", () => {
  it("applies pending files in name order and records them", async () => {
    const folder = await writeMigrations(widgets);

    const applied = await migrate(databaseUrl, folder);

    expect(applied).toEqual(["0001_create_widgets.sql", "0002_add_widget.sql"]);
    expect(await rows("SELECT name FROM widgets")).toEqual([{ name: "first" }]);
    expect(await rows("SELECT name FROM schema_migrations ORDER BY name")).toEqual([
      { name: "0001_create_widgets.sql" },
      { name: "0002_add_widget.sql" },
    ]);
  });

  it("skips files that are already applied", async () => {
    const folder = await writeMigrations(widgets);
    await migrate(databaseUrl, folder);

    const applied = await migrate(databaseUrl, folder);

    expect(applied).toEqual([]);
    // If 0002 had run again there would be two rows.
    expect(await rows("SELECT name FROM widgets")).toEqual([{ name: "first" }]);
  });

  it("applies only the new file when one is added later", async () => {
    const folder = await writeMigrations(widgets);
    await migrate(databaseUrl, folder);
    await writeFile(join(folder, "0003_add_another.sql"), "INSERT INTO widgets (name) VALUES ('second');");

    const applied = await migrate(databaseUrl, folder);

    expect(applied).toEqual(["0003_add_another.sql"]);
    expect(await rows("SELECT name FROM widgets ORDER BY id")).toEqual([{ name: "first" }, { name: "second" }]);
  });
});
