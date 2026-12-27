import { readFile } from "node:fs/promises";
import { workerIsReady } from "@ownbot/db/worker-health";

try {
  const file = process.env.OWNBOT_WORKER_READY_FILE;
  const workerId = file ? await readFile(file, "utf8") : undefined;
  if (!await workerIsReady(workerId)) process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
