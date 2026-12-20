import { expect, test, vi } from "vitest";
import { type Db, getRemoteBotSecret } from "@ownbot/db";
import { createRemoteCredentialLoader } from "./remote-credential.ts";
import type { RuntimeBot } from "./runtime-registry.ts";

vi.mock("@ownbot/db", async (importOriginal) => ({ ...await importOriginal<typeof import("@ownbot/db")>(), getRemoteBotSecret: vi.fn() }));

test("a saved bare token is sent as a bearer token, only to the address saved with it", async () => {
  vi.mocked(getRemoteBotSecret).mockResolvedValue({ userId: "user", secretId: "secret", header: "Authorization", endpointUrl: "https://agent.example/agent" });
  const load = createRemoteCredentialLoader({} as Db, { load: async () => "saved_key_value_123" } as never);
  const bot = { id: "bot" } as RuntimeBot;
  expect(await load(bot, "https://agent.example")).toEqual({ header: "Authorization", value: "Bearer saved_key_value_123" });
  expect(await load(bot, "https://other.example")).toBeUndefined();
});
