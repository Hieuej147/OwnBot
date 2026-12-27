import { type Db, getBotForUser, listGrantedConnections } from "@ownbot/db";
import { expect, test, vi } from "vitest";
import { createConnectionService, type ManagedConnector } from "./connections.ts";

vi.mock("@ownbot/db", () => ({ getBotForUser: vi.fn(), listGrantedConnections: vi.fn() }));

test("only exposes catalog logos for active connections granted to the actor's bot", async () => {
  const gmail = { slug: "gmail", name: "Gmail", logo: "https://example.test/gmail.png" };
  const catalog = vi.fn(async () => [gmail, { slug: "slack", name: "Slack", logo: "https://example.test/slack.png" }]);
  vi.mocked(getBotForUser).mockImplementation(async (_db, { userId }) => userId === "owner" ? {} as NonNullable<Awaited<ReturnType<typeof getBotForUser>>> : undefined);
  vi.mocked(listGrantedConnections).mockImplementation(async (_db, { userId, botId }) => userId === "owner" && botId === "connected"
    ? [{ app: "gmail", id: "connection", revision: 1, externalAccountId: "fixture", allowedTools: null }]
    : []);
  const db = {} as Db;
  const connector: ManagedConnector = {
    catalog,
    apps: new Set(["gmail", "slack"]),
    connect: { connectMode: "reconcile" },
    connectTtlMs: 1000,
    accounts: {
      beginConnect: vi.fn(), listActiveAccounts: vi.fn(), completeConnect: vi.fn(),
      accountIsActive: vi.fn(), deleteAccount: vi.fn(), describeToolkits: vi.fn(),
    },
    requestFailed: () => false,
    cleanupFailed: vi.fn(),
  };
  const service = createConnectionService({ db, connectors: { composio: connector } });
  const signal = new AbortController().signal;

  await expect(service.catalogForBot("other-user", "connected", signal)).rejects.toMatchObject({ code: "not_found" });
  await expect(service.catalogForBot("owner", "other-bot", signal)).resolves.toEqual([]);
  expect(catalog).not.toHaveBeenCalled();
  await expect(service.catalogForBot("owner", "connected", signal)).resolves.toEqual([{ app: "gmail", connectorId: "composio", logo: gmail.logo }]);
  expect(listGrantedConnections).toHaveBeenCalledWith(db, { userId: "owner", botId: "connected", connectorId: "composio" });
});
