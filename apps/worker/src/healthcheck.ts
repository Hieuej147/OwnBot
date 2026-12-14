import { workerIsReady } from "@ownbot/db/worker-health";

try {
  if (!await workerIsReady()) process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
