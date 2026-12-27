import { defineConfig, devices } from "@playwright/test";

const PORT = 3200;

export default defineConfig({
  testDir: ".",
  // In CI a leftover test.only is an error, and one retry (with a trace to
  // look at) separates a hiccup from a real failure.
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: `http://localhost:${PORT}`, trace: "on-first-retry" },
  // Every test runs at both sizes.
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: "npm run build -w web && npx tsx e2e/server.mts",
    cwd: "..",
    env: { PORT: String(PORT) },
    url: `http://localhost:${PORT}/v1/health`,
    // Never test against some other server that happens to use the port.
    reuseExistingServer: false,
  },
});
