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
  // Email (src/email/). Set BREVO_API_KEY to really send, or EMAIL_FILE_DIR
  // to write each email to a file (development). Neither: email is off.
  BREVO_API_KEY: z.string().min(1).optional(),
  EMAIL_FROM: z.email().optional(),
  EMAIL_FILE_DIR: z.string().min(1).optional(),
  // How long the email about a changed time or place waits, so that several
  // quick edits become one. The end-to-end tests shorten it.
  EMAIL_CHANGE_DELAY_SECONDS: z.coerce.number().int().min(0).default(60),
  // This site's public address, for the links in emails. Only the origin is
  // kept, so "https://site.dev/" can't turn into "https://site.dev//reset".
  APP_URL: z
    .url({ protocol: /^https?$/ })
    .transform((url) => new URL(url).origin)
    .optional(),
}).superRefine((env, ctx) => {
  // Rules between variables: half-configured email should stop the server at
  // startup, not fail later when somebody needs a password reset.
  const problem = (name: string, message: string) =>
    ctx.addIssue({ code: "custom", path: [name], message });

  if (env.BREVO_API_KEY && !env.EMAIL_FROM) {
    problem("EMAIL_FROM", "required when BREVO_API_KEY is set");
  }
  if (env.BREVO_API_KEY && env.EMAIL_FILE_DIR) {
    problem("EMAIL_FILE_DIR", "can't be combined with BREVO_API_KEY: choose one");
  }
  if ((env.BREVO_API_KEY || env.EMAIL_FILE_DIR) && !env.APP_URL) {
    problem("APP_URL", "required when BREVO_API_KEY or EMAIL_FILE_DIR is set (links in emails use it)");
  }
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
