import { once } from "node:events";
import { createServer, get, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, vi } from "vitest";
import { createApiDrain, shutdownServer } from "./shutdown.ts";

test("readiness fails before the API stops accepting requests", async () => {
  vi.useFakeTimers();
  try {
    const health = new Request("http://localhost/health");
    const write = new Request("http://localhost/api/bots", { method: "POST" });
    const drain = createApiDrain(() => new Response(null, { status: 204 }), () => true);
    expect((await drain.fetch(health)).status).toBe(204);

    const withdrawn = drain.stopAccepting(4_000);
    expect(drain.stopAccepting(4_000)).toBeUndefined();
    expect((await drain.fetch(health)).status).toBe(503);
    await vi.advanceTimersByTimeAsync(3_999);
    expect((await drain.fetch(write)).status).toBe(204);

    await vi.advanceTimersByTimeAsync(1);
    await withdrawn;
    expect((await drain.fetch(write)).status).toBe(503);
  } finally {
    vi.useRealTimers();
  }
});

async function openStream() {
  let stream!: ServerResponse;
  const server = createServer((_request, response) => {
    stream = response;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: open\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const request = get(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { agent: false });
  const [response] = await once(request, "response") as [IncomingMessage];
  let body = "";
  response.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; }).on("error", () => undefined);
  await once(response, "data");
  const closed = new Promise<string>((resolve) => response.once("close", () => resolve(body)));
  return { server, stream: () => stream, closed };
}

test("a drain window lets an open stream finish before the server closes it", async () => {
  const { server, stream, closed } = await openStream();
  const shutdown = shutdownServer({ server, drainMs: 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  stream().end("data: done\n\n");
  expect(await closed).toBe("data: open\n\ndata: done\n\n");
  await shutdown;
  expect(server.listening).toBe(false);
});

test("a drain window closes streams that outlive it", async () => {
  const { server, closed } = await openStream();
  await shutdownServer({ server, drainMs: 20 });
  expect(await closed).toBe("data: open\n\n");
  expect(server.listening).toBe(false);
});
