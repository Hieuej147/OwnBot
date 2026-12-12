import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { createDb, currentDatabaseName } from "../../../packages/db/src/index.ts";
import { createSecretStore } from "../../../packages/adapters/src/index.ts";
import { createDbSecretRecords } from "../../../packages/runner/src/services/secrets.ts";
import { assertE2eDatabaseUrl, E2E_DATABASE_NAME, e2ePorts, LOOPBACK } from "./environment.ts";

const webDir = fileURLToPath(new URL("..", import.meta.url));
const dbDir = fileURLToPath(new URL("../../../packages/db", import.meta.url));
const { api, web } = e2ePorts();
const origin = `http://${LOOPBACK}:${web}`;
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  CI: process.env.CI,
  PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
  OWNBOT_E2E_API_PORT: String(api),
  OWNBOT_E2E_WEB_PORT: String(web),
  NODE_ENV: "test",
  PORT: String(api),
  OWNBOT_SINGLE_USER: "true",
  OWNBOT_PUBLIC_URL: origin,
  TRUSTED_ORIGINS: origin,
  THREAD_TITLES: "off",
  MESSAGING_ENABLED: "0",
  SANDBOX_PROVIDER: "fake",
  LOG_COLOR: "off",
};

let child: ReturnType<typeof spawn> | undefined;
let interrupted: number | undefined;
function interrupt(code: number) {
  if (interrupted !== undefined) return;
  interrupted = code;
  // Playwright handles SIGINT and tears down its webServer processes before exiting.
  child?.kill("SIGINT");
}
const onInt = () => interrupt(130);
const onTerm = () => interrupt(143);
process.on("SIGINT", onInt);
process.on("SIGTERM", onTerm);

async function execNode(args: string[], cwd: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<number> {
  child = spawn(process.execPath, args, { cwd, env: { ...env, ...extraEnv }, stdio: "inherit", detached: process.platform !== "win32" });
  try {
    const [code] = await once(child, "exit") as [number | null, NodeJS.Signals | null];
    return code ?? 1;
  } finally {
    child = undefined;
  }
}

async function run(): Promise<number> {
  let postgres;
  let artifactsDir: string | undefined;
  let webDist: string | undefined;
  try {
    postgres = await new PostgreSqlContainer("pgvector/pgvector:pg16")
      .withDatabase(E2E_DATABASE_NAME)
      .withPassword(randomUUID())
      .start();
  } catch (error) {
    throw new Error("Could not start the E2E Postgres container. Check that Docker is running and accessible.", { cause: error });
  }
  try {
    if (interrupted !== undefined) return interrupted;
    const databaseUrl = postgres.getConnectionUri();
    assertE2eDatabaseUrl(databaseUrl);
    const handle = createDb(databaseUrl);
    try {
      if (await currentDatabaseName(handle.db) !== E2E_DATABASE_NAME) {
        throw new Error(`Refusing to migrate any database other than ${E2E_DATABASE_NAME}`);
      }
    } finally {
      await handle.close();
    }
    env.DATABASE_URL = databaseUrl;
    const data = fileURLToPath(new URL("../../../data/", import.meta.url));
    await mkdir(data, { recursive: true });
    artifactsDir = await mkdtemp(join(data, "e2e-artifacts-"));
    env.ARTIFACTS_DIR = artifactsDir;
    webDist = await mkdtemp(join(data, "e2e-web-"));
    env.OWNBOT_E2E_WEB_DIST = webDist;
    if (interrupted !== undefined) return interrupted;
    const migrated = await execNode(["node_modules/drizzle-kit/bin.cjs", "migrate", "--config=drizzle.config.ts"], dbDir);
    if (interrupted !== undefined) return interrupted;
    if (migrated !== 0) return migrated;
    const vault = createDb(databaseUrl);
    const encryptionKey = `fixture-${randomUUID()}`;
    try {
      await createSecretStore({ encryptionKey, records: createDbSecretRecords(vault.db) }).start();
      env.OWNBOT_SECRETS_KEY = encryptionKey;
    } finally {
      await vault.close();
    }
    // Each test opens a fresh browser context. The Vite dev server would send it every source module
    // again on each page load, which uses up the test timeout on a small CI runner.
    const built = await execNode(
      ["node_modules/vite/bin/vite.js", "build", "--outDir", webDist, "--emptyOutDir", "--logLevel", "warn"],
      webDir, { NODE_ENV: "production" },
    );
    if (interrupted !== undefined) return interrupted;
    if (built !== 0) return built;
    const args = process.argv.slice(process.argv[2] === "--" ? 3 : 2);
    return await execNode(["node_modules/@playwright/test/cli.js", "test", ...args], webDir);
  } finally {
    try { await postgres.stop(); }
    finally {
      for (const dir of [artifactsDir, webDist]) if (dir) await rm(dir, { recursive: true, force: true });
    }
  }
}

try {
  const code = await run();
  process.exitCode = interrupted ?? code;
} finally {
  process.off("SIGINT", onInt);
  process.off("SIGTERM", onTerm);
}
