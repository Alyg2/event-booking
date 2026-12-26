import { z } from "zod";

const configSchema = z.object({
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  JWT_SECRET: z.string().min(32),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0),
  PORT: z.coerce.number().int().positive().default(3000),
  // Folder of the built web app. Set in production (the Docker image), where
  // Express serves the web app and the API from one origin. Unset in
  // development, where Vite serves the web app.
  WEB_DIST_DIR: z.string().min(1).optional(),
  // Optional name for this server, returned by GET /v1/health so you can see
  // which instance behind a load balancer answered (e.g. "api-1"). When
  // unset, index.ts uses the machine's hostname (in Docker: the container id).
  INSTANCE_ID: z.string().min(1).optional(),
});

export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {}

// Fail fast: validate every variable once at startup instead of crashing
// later on first use. Messages name the variable but never echo its value,
// because values may be secrets.
export function loadConfig(env: Record<string, string | undefined>): Config {
  const result = configSchema.safeParse(env);
  if (result.success) return result.data;

  const problems = result.error.issues.map(
    (issue) => `  ${issue.path.join(".")}: ${issue.message}`,
  );
  throw new ConfigError(`Invalid environment configuration:\n${problems.join("\n")}`);
}
