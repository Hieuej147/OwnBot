import { afterEach, expect, test, vi } from "vitest";
import type { Db } from "@ownbot/db";
import { createProviderSettings } from "./provider-settings.ts";

afterEach(() => vi.unstubAllEnvs());

test("the owner Claude catalog uses the supervisor without claiming the provider home", async () => {
  vi.stubEnv("MODEL_GATEWAY_ENABLED", "true");
  const models = { models: [{ id: "sonnet", name: "Sonnet", efforts: ["high"] }] };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(models));
  const ownerId = vi.fn(async () => "owner");
  const settings = createProviderSettings({
    url: "http://supervisor.test", token: "test", fetch,
    account: { db: {} as Db, ownerId },
  });
  await expect(settings.models("claude")).resolves.toMatchObject(models);
  expect(fetch.mock.calls[0]?.[0].toString()).toBe("http://supervisor.test/providers/claude/offline/models");
  expect(ownerId).not.toHaveBeenCalled();
});
