import { getProviderAccount, hasMemberProvider, hasSharedCliAccess, type Db } from "@ownbot/db";
import { expect, test, vi } from "vitest";
import { resolveProviderAccess } from "./provider-access.ts";

vi.mock("@ownbot/db", () => ({ getProviderAccount: vi.fn(), hasMemberProvider: vi.fn(), hasSharedCliAccess: vi.fn() }));

test("provider access keeps host credentials scoped to the owner and shared access scoped to a bot", async () => {
  const db = {} as Db;
  const cliOwner = async (userId: string) => userId === "owner";
  const deps = { db, cliOwner };
  vi.mocked(hasSharedCliAccess).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  vi.mocked(hasMemberProvider).mockResolvedValueOnce(true);

  expect(await resolveProviderAccess(deps, "owner", "cursor")).toBe("host");
  expect(await resolveProviderAccess(deps, "admin", "cursor")).toBe("unavailable");
  expect(await resolveProviderAccess(deps, "member", "claude")).toBe("pending");
  expect(await resolveProviderAccess(deps, "member", "claude", { botId: "shared" })).toBe("shared");
  expect(await resolveProviderAccess(deps, "other-member", "claude", { botId: "shared" })).toBe("unavailable");
  expect(await resolveProviderAccess(deps, "member", "claude", { botId: "private", workspacePrivate: true })).toBe("unavailable");
  expect(hasSharedCliAccess).toHaveBeenCalledTimes(2);
  expect(hasSharedCliAccess).toHaveBeenNthCalledWith(1, db, { userId: "member", botId: "shared" }, "claude");
  expect(hasSharedCliAccess).toHaveBeenNthCalledWith(2, db, { userId: "other-member", botId: "shared" }, "claude");
});

test("only a ready account of the current actor admits a private CLI bot", async () => {
  vi.mocked(getProviderAccount).mockImplementation(async (_db, { userId, provider }) => userId === "member-a" && provider === "claude" ? {
    userId, provider, homeRef: crypto.randomUUID(), homeGeneration: 2, revision: 3, state: "ready", writer: null, writerExpiresAt: null,
  } : undefined);
  const deps = { db: {} as Db };
  const bot = { botId: "private", restricted: true, workspacePrivate: true };
  expect(await resolveProviderAccess(deps, "member-a", "claude", bot)).toBe("own_sign_in");
  expect(await resolveProviderAccess(deps, "member-b", "claude", bot)).toBe("unavailable");
  expect(await resolveProviderAccess(deps, "member-a", "codex", bot)).toBe("unavailable");
});
