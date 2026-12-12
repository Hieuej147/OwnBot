import { expect, test, vi } from "vitest";
import type { Db } from "@ownbot/db";
import { listApiKeys, listSecretRequests, listVaultMetadata } from "@ownbot/db";
import { createVaultService } from "./vault.ts";

vi.mock("@ownbot/db", () => ({ listApiKeys: vi.fn(), listSecretRequests: vi.fn(), listVaultMetadata: vi.fn() }));

const userId = crypto.randomUUID();
const botId = crypto.randomUUID();
const id = crypto.randomUUID();
const threadId = crypto.randomUUID();
const createdAt = new Date("2026-01-01T00:00:00Z");
const origin = "https://inventory.example.test";
const vault = createVaultService({} as Db, "fixture encryption key");
const metadata = { id, userId, botId, name: "inventory", label: "Inventory", origin, auth: { type: "bearer" as const }, revision: 1 };

test("returns only public fields for a stored key", async () => {
  vi.mocked(listApiKeys).mockResolvedValue([{ ...metadata, botIds: [botId], createdAt, lastUsedAt: null }]);
  vi.mocked(listVaultMetadata).mockResolvedValue({ ownBots: [], logins: [], configuredMcp: [], personalMcp: [] });
  expect((await vault.list(userId)).keys).toEqual([{
    id, name: "inventory", label: "Inventory", origin, authType: "bearer", botIds: [botId], createdAt: createdAt.toISOString(), lastUsedAt: null,
  }]);
});

test("shows when a card replaces a key without returning its revision", async () => {
  const runId = crypto.randomUUID();
  const request = {
    id, botId, botName: "Warehouse", threadId, runId, toolCallId: "vault-request",
    prompt: { name: metadata.name, label: metadata.label, origin, auth: metadata.auth, previous: { id, revision: 1 } },
  };
  vi.mocked(listSecretRequests).mockResolvedValue([{ ...request, run: {} as Awaited<ReturnType<typeof listSecretRequests>>[number]["run"] }]);
  expect((await vault.requests(userId)).requests).toEqual([{
    id, botId, botName: "Warehouse", threadId, name: "inventory", label: "Inventory", origin,
    auth: { type: "bearer" }, replacing: true,
  }]);
});
