import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

// Apply every .sql file in `folder` that isn't recorded in schema_migrations
// yet, in name order. Returns the names of the files it applied.
// Forward-only: there are no "down" migrations; a mistake is fixed by a new file.
export async function migrate(databaseUrl: string, folder: string): Promise<string[]> {
  // One plain Client is one connection for the whole run.
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const { rows } = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const alreadyApplied = new Set(rows.map((row) => row.name));

    // Names start with a zero-padded number (0001_...), so sorting the names
    // as text puts them in the order they were written.
    const files = (await readdir(folder)).filter((name) => name.endsWith(".sql")).sort();
    const pending = files.filter((name) => !alreadyApplied.has(name));

    for (const name of pending) {
      const sql = await readFile(join(folder, name), "utf8");
      // No parameters here, so pg sends the file as one simple query, which
      // may hold several statements separated by semicolons.
      // The file's SQL and its record commit together or not at all, so a
      // file is never half-applied, or applied but unrecorded.
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        // Stop the run here: later files may depend on this one.
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Migration ${name} failed: ${reason}`, { cause: error });
      }
    }

    return pending;
  } finally {
    await client.end();
  }
}
