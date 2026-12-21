import pg from "pg";
import { TEST_DATABASE_URL } from "./config.js";

// Run one statement on the built-in "postgres" database of the test server.
// CREATE/DROP DATABASE can't run while connected to the database itself.
async function onAdminDatabase(sql: string): Promise<void> {
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    await admin.query(sql);
  } finally {
    await admin.end();
  }
}

function guardedName(name: string): string {
  if (!name.endsWith("_test")) {
    throw new Error(`Refusing to touch database "${name}": its name must end in _test`);
  }
  // Database names can't be $1 parameters, so quote them as identifiers.
  return pg.escapeIdentifier(name);
}

// Drop the database if it exists, create it empty, and return its URL.
export async function recreateDatabase(name: string): Promise<string> {
  await dropDatabase(name);
  await onAdminDatabase(`CREATE DATABASE ${guardedName(name)}`);
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${name}`;
  return url.toString();
}

// WITH (FORCE) disconnects anyone still connected, so a test that forgot to
// close a connection can't block the drop.
export async function dropDatabase(name: string): Promise<void> {
  await onAdminDatabase(`DROP DATABASE IF EXISTS ${guardedName(name)} WITH (FORCE)`);
}
