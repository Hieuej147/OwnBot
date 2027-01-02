import { randomUUID } from "node:crypto";
import { createDb, users } from "@ownbot/db";
import { createScratchDatabase, migrateScratchDatabase } from "@ownbot/db/migration-test-db";
import { expect, test, vi } from "vitest";
import { createProviderSettings } from "../../../apps/server/src/services/provider-settings.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("owner provider edits use one connection for both provider locks", async () => {
  const scratch = await createScratchDatabase();
  const { db, close } = createDb(scratch.url, { DB_POOL_MAX: "1" });
  const ownerId = randomUUID();
  try {
    await migrateScratchDatabase(scratch);
    await db.insert(users).values({ id: ownerId, email: "owner@example.test" });
    vi.stubEnv("MODEL_GATEWAY_ENABLED", "true");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({
      id: "claude", status: "connecting", acceptsKey: true, version: "fixture", versions: ["fixture"],
    }));
    const service = createProviderSettings({
      url: "http://supervisor.example.test", token: "fixture-token", fetch,
      account: { db, ownerId: async () => ownerId },
    });
    await expect(service.command("claude", { action: "connect" })).resolves.toMatchObject({ status: "connecting" });
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
    await close();
    await scratch.drop();
  }
});
