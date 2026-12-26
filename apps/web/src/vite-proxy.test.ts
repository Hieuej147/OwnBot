import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { resolveConfig } from "vite";

const webDir = fileURLToPath(new URL("../", import.meta.url));

afterEach(() => vi.unstubAllEnvs());

test.each([
  { name: "prefers the root env file", rootEnv: 'export PORT="31987"', serverEnv: "PORT=31986", port: 31987 },
  { name: "reads the legacy server env file if the root file is absent", serverEnv: "PORT=31986", port: 31986 },
  { name: "prefers the shell port", shellPort: "31988", rootEnv: "PORT=31987", port: 31988 },
  { name: "uses the default for an empty shell override", shellPort: "", rootEnv: "PORT=31987", port: 3000 },
  { name: "uses the default if the root file omits the port", rootEnv: "", serverEnv: "PORT=31986", port: 3000 },
  { name: "uses the default if both env files are absent", port: 3000 },
])("$name", async ({ shellPort, rootEnv, serverEnv, port }) => {
  const fixture = mkdtempSync(join(webDir, ".vite-proxy-test-"));
  try {
    const web = join(fixture, "apps/web");
    const server = join(fixture, "apps/server");
    const devTools = join(fixture, "packages/dev-tools");
    mkdirSync(web, { recursive: true });
    mkdirSync(server, { recursive: true });
    mkdirSync(devTools, { recursive: true });
    const configFile = join(web, "vite.config.ts");
    copyFileSync(join(webDir, "vite.config.ts"), configFile);
    for (const file of ["host-env.ts", "model-gateway-docker.ts"]) {
      copyFileSync(join(webDir, "../../packages/dev-tools", file), join(devTools, file));
    }
    if (rootEnv !== undefined) {
      writeFileSync(join(fixture, ".env"), `${rootEnv}\nVITE_PROXY_TEST_SERVER_ONLY=private-fixture\n`);
    }
    if (serverEnv !== undefined) {
      writeFileSync(join(server, ".env"), `${serverEnv}\nVITE_PROXY_TEST_SERVER_ONLY=private-fixture\n`);
    }
    writeFileSync(join(web, ".env"), "VITE_PROXY_TEST_WEB_ONLY=public-fixture\n");
    vi.stubEnv("PORT", shellPort);
    vi.stubEnv("VITE_PROXY_TEST_SERVER_ONLY", undefined);
    vi.stubEnv("VITE_PROXY_TEST_WEB_ONLY", undefined);

    const config = await resolveConfig({ root: fixture, configFile }, "serve", "development");
    expect(config.server.proxy?.["/api"]).toMatchObject({ target: `http://127.0.0.1:${port}` });
    expect(process.env.PORT).toBe(shellPort);
    expect(config.env.VITE_PROXY_TEST_WEB_ONLY).toBe("public-fixture");
    expect(config.env.VITE_PROXY_TEST_SERVER_ONLY).toBeUndefined();
    expect(process.env.VITE_PROXY_TEST_SERVER_ONLY).toBeUndefined();
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
