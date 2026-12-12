import { countReadyWorkers, createDb } from "@ownbot/db";

const handle = createDb();
try {
  if (await countReadyWorkers(handle.db) === 0) process.exitCode = 1;
} catch {
  process.exitCode = 1;
} finally {
  await handle.close();
}
