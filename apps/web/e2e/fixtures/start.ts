import { assertE2eDatabaseUrl, e2ePorts, LOOPBACK } from "../environment.ts";

if (process.env.NODE_ENV !== "test" || process.env.OWNBOT_SINGLE_USER !== "true" || process.env.SANDBOX_PROVIDER !== "fake") {
  throw new Error("Start the isolated E2E stack with pnpm test:e2e");
}
assertE2eDatabaseUrl(process.env.DATABASE_URL);

switch (process.argv[2]) {
  case "server": {
    const { startServer } = await import("../../../server/src/index.ts");
    await startServer(LOOPBACK, { readyTemplateProviders: async () => ["claude", "codex"] });
    break;
  }
  case "worker": {
    const { startFakeWorker } = await import("./worker.ts");
    await startFakeWorker();
    break;
  }
  case "web": {
    const { createServer } = await import("vite");
    const server = await createServer({
      mode: "e2e",
      envDir: false,
      server: { host: LOOPBACK, port: e2ePorts().web, strictPort: true },
    });
    await server.listen();
    break;
  }
  default:
    throw new Error("Choose an E2E process: server, worker, or web");
}
