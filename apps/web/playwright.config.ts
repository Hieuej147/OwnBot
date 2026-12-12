import { defineConfig, devices } from "@playwright/test";
import { e2ePorts, LOOPBACK } from "./e2e/environment.ts";

const { api, web } = e2ePorts();
const baseURL = `http://${LOOPBACK}:${web}`;
const start = "node --import tsx e2e/fixtures/start.ts";
const managed = {
  reuseExistingServer: false,
  timeout: 60_000,
  gracefulShutdown: { signal: "SIGTERM" as const, timeout: 10_000 },
};

export default defineConfig({
  testDir: "./e2e",
  tsconfig: "./e2e/tsconfig.json",
  forbidOnly: Boolean(process.env.CI),
  workers: 1,
  expect: { timeout: 10_000 },
  reporter: "list",
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  use: { baseURL, headless: true, trace: "retain-on-failure", screenshot: "only-on-failure" },
  webServer: [
    { ...managed, name: "API", command: `${start} server`, url: `http://${LOOPBACK}:${api}/health` },
    { ...managed, name: "Worker", command: `${start} worker`, wait: { stdout: /"event":"worker\.ready"/ } },
    { ...managed, name: "Web", command: `${start} web`, url: baseURL },
  ],
});
