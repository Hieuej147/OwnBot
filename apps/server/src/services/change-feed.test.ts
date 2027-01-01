import { Hono } from "hono";
import { expect, onTestFinished, test, vi } from "vitest";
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

function feedApp(checkCredential: () => Promise<boolean>) {
  let notify!: (payload: string) => void;
  const listen = vi.fn<DatabaseHandle["listen"]>(async (channel, deliver) => {
    if (channel === CHANGE_CHANNEL) notify = deliver;
    return { async unlisten() {} };
  });
  const userId = crypto.randomUUID();
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("actorId", userId);
    c.set("checkCredential", checkCredential);
    await next();
  });
  app.route("/api/events", eventRoutes(createChangeFeed(listen), testLimitStore()));
  const send = (topic: string, id = crypto.randomUUID()) => notify(JSON.stringify({ userIds: [userId], change: { topic, id } }));
  return { app, send };
}

async function openFrames(app: Hono) {
  const reader = (await app.request("/api/events")).body!.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  onTestFinished(() => reader.cancel());
  return async function next(): Promise<string | undefined> {
    while (!buffered.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) return undefined;
      buffered += decoder.decode(value, { stream: true });
    }
    const boundary = buffered.indexOf("\n\n");
    const frame = buffered.slice(0, boundary);
    buffered = buffered.slice(boundary + 2);
    return frame.split("\n")[0]!.slice("event: ".length);
  };
}

test("one credential check covers every change queued before it", async () => {
  const checkCredential = vi.fn(async () => true);
  const { app, send } = feedApp(checkCredential);
  const next = await openFrames(app);
  expect(await next()).toBe("ready");
  expect(checkCredential).toHaveBeenCalledTimes(1);
  for (let index = 0; index < 5; index += 1) send("channel");
  for (let index = 0; index < 5; index += 1) expect(await next()).toBe("changed");
  expect(checkCredential).toHaveBeenCalledTimes(2);
});

test("a change queued after the credential is revoked is never written", async () => {
  let valid = true;
  const { app, send } = feedApp(async () => valid);
  const next = await openFrames(app);
  expect(await next()).toBe("ready");
  valid = false;
  send("channel");
  expect(await next()).toBeUndefined();
});

test("idle pings recheck the credential once a minute and still close a revoked stream", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => { vi.useRealTimers(); });
  let valid = true;
  const checkCredential = vi.fn(async () => valid);
  const { app } = feedApp(checkCredential);
  const next = await openFrames(app);
  expect(await next()).toBe("ready");
  for (let ping = 1; ping <= 4; ping += 1) {
    vi.advanceTimersByTime(15_000);
    expect(await next()).toBe("ping");
  }
  expect(checkCredential).toHaveBeenCalledTimes(2);
  valid = false;
  for (let ping = 1; ping <= 3; ping += 1) {
    vi.advanceTimersByTime(15_000);
    expect(await next()).toBe("ping");
  }
  vi.advanceTimersByTime(15_000);
  expect(await next()).toBeUndefined();
});
