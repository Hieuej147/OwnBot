import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { beginHostDrain, countReadyWorkers, countRunningHostRuns, createDb, endHostDrain, readHostDrain, renewHostDrain, type Db } from "@ownbot/db";
import { z } from "zod";

const POLL_MS = 5_000;
const GRACE_MS = 2 * 60 * 60_000;
const USAGE = "Usage: host-drain begin --reason backup|update --wait <seconds> [--owner <uuid>] | status | end [--owner <uuid>]";

async function run(db: Db, action: string, values: { owner?: string; reason?: string; wait?: string }) {
  if (action === "end") {
    await endHostDrain(db, values.owner);
    return 0;
  }
  if (action === "status") {
    const drain = await readHostDrain(db);
    const running = await countRunningHostRuns(db);
    console.log(JSON.stringify({ running, drain: drain ? { reason: drain.reason, startedAt: drain.startedAt, expiresAt: drain.expiresAt } : null }));
    return 0;
  }

  const owner = values.owner ?? randomUUID();
  const reason = values.reason === "backup" ? "backup" : "update";
  const waitMs = Number(values.wait) * 1_000;
  const deadline = performance.now() + waitMs;
  if (!await beginHostDrain(db, { owner, reason, ttlMs: waitMs + GRACE_MS })) {
    console.error("Another operation owns the host drain.");
    return 5;
  }
  let previous: number | undefined;
  while (true) {
    const running = await countRunningHostRuns(db);
    if (previous !== running) console.log(`Running runs: ${running}`);
    previous = running;
    if (!running) return 0;
    if (!await countReadyWorkers(db)) return 4;
    const untilDeadline = deadline - performance.now();
    if (untilDeadline <= 0) return 3;
    await setTimeout(Math.min(POLL_MS, untilDeadline));
    const ttlMs = Math.max(0, deadline - performance.now()) + GRACE_MS;
    if (!await renewHostDrain(db, owner, ttlMs)) {
      console.error("The host drain ended while waiting.");
      return 5;
    }
  }
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    owner: { type: "string" }, reason: { type: "string" }, wait: { type: "string" },
  } });
  const [action] = positionals;
  const endOrStatus = (action === "end" || action === "status") && values.reason === undefined && values.wait === undefined;
  const begin = action === "begin" && (values.reason === "backup" || values.reason === "update")
    && /^\d{1,6}$/.test(values.wait ?? "");
  if (positionals.length !== 1 || (!begin && !endOrStatus) || (action === "status" && values.owner !== undefined)
      || (values.owner !== undefined && !z.string().uuid().safeParse(values.owner).success)) {
    console.error(USAGE);
    return 2;
  }
  const handle = createDb();
  try { return await run(handle.db, action!, values); }
  finally { await handle.close(); }
}

try { process.exitCode = await main(); }
catch { console.error("Could not access OwnBot host drain state."); process.exitCode = 6; }
