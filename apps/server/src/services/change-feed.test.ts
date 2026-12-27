import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { CHANGE_CHANNEL, type DatabaseHandle } from "@ownbot/db";
import { eventRoutes } from "../routes/events.ts";
import { testLimitStore } from "./limit-store.test-helper.ts";
import { createChangeFeed } from "./change-feed.ts";

test("the stream sends a new ready frame after the shared database listener reconnects", async () => {
  const listen = vi.fn<DatabaseHandle["listen"]>(async (_channel, _notify, ready) => {
    ready?.();
    return { async unlisten() {} };
  });
  const userId = crypto.randomUUID();
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("actorId", userId);
    c.set("checkCredential", async () => true);
    await next();
  });
  app.route("/api/events", eventRoutes(createChangeFeed(listen), testLimitStore()));

  const response = await app.request("/api/events");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  async function read() {
    return decoder.decode((await reader.read()).value);
  }
  try {
    expect(await read()).toContain("event: ready");
    const [channel, notify, reconnected] = listen.mock.calls[0]!;
    expect(channel).toBe(CHANGE_CHANNEL);
    notify(JSON.stringify({ userIds: [userId], change: { topic: "bots" } }));
    expect(await read()).toBe('event: changed\ndata: {"topic":"bots"}\n\n');
    reconnected?.();
    expect(await read()).toContain("event: ready");
  } finally {
    await reader.cancel();
  }
});
