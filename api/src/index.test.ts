import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const apiDir = fileURLToPath(new URL("..", import.meta.url));

// Runs the real entry point as a separate process and collects what it prints.
function runServer(env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: apiDir, env });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("exit", (code) => resolve({ code, output }));
  });
}

describe("server entry point", () => {
  it("exits with code 1 and names the missing variables when config is invalid", async () => {
    const env = { ...process.env };
    for (const name of ["DATABASE_URL", "REDIS_URL", "JWT_SECRET", "TRUST_PROXY_HOPS", "PORT"]) {
      delete env[name];
    }

    const { code, output } = await runServer(env);

    expect(code).toBe(1);
    expect(output).toContain("invalid configuration");
    expect(output).toContain("DATABASE_URL");
    expect(output).toContain("JWT_SECRET");
  }, 20_000);

  it("exits with code 1, without claiming to listen, when the port is taken", async () => {
    // Occupy a free port first, so the server can't have it.
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, resolve));
    const { port } = blocker.address() as AddressInfo;

    try {
      const { code, output } = await runServer({
        ...process.env,
        DATABASE_URL: "postgres://unused@localhost:1/unused",
        REDIS_URL: "redis://localhost:6379/1",
        JWT_SECRET: "a".repeat(32),
        TRUST_PROXY_HOPS: "0",
        PORT: String(port),
      });

      expect(code).toBe(1);
      expect(output).toContain("server failed to start");
      expect(output).not.toContain("api listening");
    } finally {
      blocker.close();
    }
  }, 20_000);
});
