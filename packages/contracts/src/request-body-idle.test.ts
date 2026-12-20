import { once } from "node:events";
import { createServer, type IncomingMessage, request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import { limitIdleRequestBodies } from "./request-body-idle.node.ts";

afterEach(() => { vi.useRealTimers(); });

test("an upload outlasts any total deadline while bytes arrive and ends once it stalls", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const server = createServer();
  limitIdleRequestBodies(server, 1_000);
  expect(server.requestTimeout).toBe(0);
  const incoming = once(server, "request") as Promise<[IncomingMessage]>;
  await once(server.listen(0, "127.0.0.1"), "listening");
  const client = request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, method: "PUT" });
  client.on("error", () => {});
  try {
    client.write("a");
    const [body] = await incoming;
    body.on("error", () => {});
    await once(body, "data");
    for (let step = 0; step < 5; step += 1) {
      client.write("b");
      await once(body, "data");
      vi.advanceTimersByTime(1_000);
      expect(body.destroyed).toBe(false);
    }
    vi.advanceTimersByTime(1_000);
    expect(body.destroyed).toBe(true);
  } finally {
    client.destroy();
    server.closeAllConnections();
    server.close();
  }
});
