import { assertE2eDatabaseUrl, e2ePorts, LOOPBACK } from "../environment.ts";

if (process.env.NODE_ENV !== "test" || process.env.OWNBOT_SINGLE_USER !== "true" || process.env.SANDBOX_PROVIDER !== "fake") {
  throw new Error("Start the isolated E2E stack with pnpm test:e2e");
}
assertE2eDatabaseUrl(process.env.DATABASE_URL);

switch (process.argv[2]) {
  case "server": {
    const { startServer } = await import("../../../server/src/index.ts");
    // One E2E user sends many turns back to back, far above a person's pace.
    await startServer(LOOPBACK, { readyTemplateProviders: async () => ["claude", "codex"], sendRequestsPerMinute: 1_000 });
    break;
  }
  case "worker": {
    const { startFakeWorker } = await import("./worker.ts");
    await startFakeWorker();
    break;
  }
  case "web": {
    const outDir = process.env.OWNBOT_E2E_WEB_DIST;
    if (!outDir) throw new Error("OwnBot E2E requires the web build from e2e/run.ts");
    const { preview } = await import("vite");
    await preview({ envDir: false, build: { outDir }, preview: { host: LOOPBACK, port: e2ePorts().web, strictPort: true } });
    break;
  }
  default:
    throw new Error("Choose an E2E process: server, worker, or web");
}
