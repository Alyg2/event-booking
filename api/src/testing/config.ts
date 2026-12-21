// The one place that says where tests run. Defaults match docker-compose.yml
// locally and the service containers in CI; override with environment
// variables if your setup differs.
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://event_booking:event_booking@localhost:5432/event_booking_test";
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6379/1";

// Tests wipe data between runs, so refuse anything that isn't clearly a test
// target: the database name must end in _test, and Redis must not be
// database 0 (the app's default). Messages name the database, never the URL,
// because URLs can contain passwords.
export function assertTestTargets(databaseUrl: string, redisUrl: string): void {
  const database = new URL(databaseUrl).pathname.slice(1);
  if (!database.endsWith("_test")) {
    throw new Error(`Refusing to run tests against database "${database}": its name must end in _test`);
  }

  const redisDb = Number(new URL(redisUrl).pathname.slice(1) || "0");
  if (redisDb === 0) {
    throw new Error("Refusing to run tests against Redis database 0: use another index, e.g. /1");
  }
}
