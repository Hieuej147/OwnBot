import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import diagnosticsChannel from "node:diagnostics_channel";
import type { AddressInfo, Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type GuardedRequestInput, GuardedHttpError, type Resolver, guardedRequest, sseData } from "@ownbot/adapters";
import { HOSTILE_LIMITS, HOSTILE_STREAM_FIXTURES } from "./agui-hostile-fixtures.ts";
import { TRANSPORT_FIXTURES } from "./agui-transport-fixtures.ts";

/**
 * adapters guarded-http against a local HTTP server. Endpoints are reached
 * by names under .invalid, which no DNS answers: a request that connects at all went to the address
 * the test resolver gave, through the pinned lookup.
 */

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

let server: Server;
let port: number;
let handler: Handler = (_request, response) => response.end();
const seen: Array<{ host: string | undefined; url: string | undefined }> = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    seen.push({ host: request.headers.host, url: request.url });
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** A resolver that knows only the names given, each with its addresses. */
function resolverOf(names: Record<string, string[]>): Resolver & { asked: string[] } {
  const asked: string[] = [];
  const resolve = async (hostname: string) => {
    asked.push(hostname);
    const addresses = names[hostname];
    if (!addresses) throw new Error(`ENOTFOUND ${hostname}`);
    return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  return Object.assign(resolve, { asked });
}

function input(overrides: Partial<GuardedRequestInput> & { resolve: Resolver }): GuardedRequestInput {
  return {
    url: `http://agent.invalid:${port}/ag-ui`,
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: "{}",
    signal: new AbortController().signal,
    allowPrivate: true,
    connectTimeoutMs: 2000,
    idleTimeoutMs: 2000,
    maxBodyBytes: 1024 * 1024,
    expectContentType: "text/event-stream",
    ...overrides,
  };
}

const sse = (data: string) => `data: ${data}\n\n`;

/**
 * Writes and resolves once the chunk was handed to the socket. Since Node 24.22 a chunked
 * ServerResponse holds writes until the next tick, so ending the socket right after write()
 * would drop them before they were ever sent.
 */
const written = (response: ServerResponse, chunk: string) =>
  new Promise<void>((resolve, reject) => response.write(chunk, (error) => (error ? reject(error) : resolve())));

async function text(body: AsyncIterable<Uint8Array>): Promise<string> {
  let out = "";
  for await (const chunk of body) out += Buffer.from(chunk).toString("utf8");
  return out;
}

async function failureOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GuardedHttpError) return error.failure;
    throw error;
  }
  throw new Error("the request did not fail");
}

/** Plays a fixture body: strings are written, numbers pause. */
function writeBody(response: ServerResponse, body: Array<string | number>): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  void (async () => {
    for (const part of body) {
      if (response.destroyed) return;
      if (typeof part === "number") await new Promise((resolve) => setTimeout(resolve, part));
      else response.write(part);
    }
    response.end();
  })();
}

describe("socket address pinning with node:http lookup", () => {
  test("the socket goes to the address the resolver gave; Host keeps the name; the system resolver is never asked", async () => {
    handler = (_request, response) => response.writeHead(200, { "content-type": "text/event-stream" }).end(sse("ok"));
    const resolve = resolverOf({ "agent.invalid": ["127.0.0.1"] });
    seen.length = 0;
    const response = await guardedRequest(input({ resolve }));
    expect(response.address).toBe("127.0.0.1");
    expect(await text(response.body)).toBe(sse("ok"));
    expect(seen).toEqual([{ host: `agent.invalid:${port}`, url: "/ag-ui" }]);
    expect(resolve.asked).toEqual(["agent.invalid"]);
  });

  test("the name is resolved once per request, never again by the socket (no rebinding window)", async () => {
    handler = (_request, response) => response.writeHead(200, { "content-type": "text/event-stream" }).end();
    let calls = 0;
    // First answer is checked and dialled; any later answer would be the metadata address.
    const resolve: Resolver = async () => (calls++ === 0 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "169.254.169.254", family: 4 }]);
    const response = await guardedRequest(input({ resolve }));
    await text(response.body);
    expect(calls).toBe(1);
  });

  test("an IP literal is dialled as is, without asking the resolver", async () => {
    handler = (_request, response) => response.writeHead(200, { "content-type": "text/event-stream" }).end();
    const resolve = resolverOf({});
    const response = await guardedRequest(input({ url: `http://127.0.0.1:${port}/`, resolve }));
    await text(response.body);
    expect(resolve.asked).toEqual([]);
  });
});

describe("addresses", () => {
  test.each([
    ["a private address when private is not allowed", ["10.0.0.1"], false],
    ["loopback when private is not allowed", ["127.0.0.1"], false],
    ["the metadata address even when private is allowed", ["169.254.169.254"], true],
    ["a name that also resolves to a forbidden address", ["127.0.0.1", "169.254.169.254"], true],
    ["an IPv4-mapped metadata address", ["::ffff:169.254.169.254"], true],
  ])("refuses %s, before connecting", async (_name, addresses, allowPrivate) => {
    seen.length = 0;
    const resolve = resolverOf({ "agent.invalid": addresses });
    expect(await failureOf(guardedRequest(input({ resolve, allowPrivate })))).toBe("address_not_allowed");
    expect(seen).toEqual([]);
  });

  test("a literal private address when private is not allowed", async () => {
    expect(await failureOf(guardedRequest(input({ url: `http://127.0.0.1:${port}/`, allowPrivate: false, resolve: resolverOf({}) })))).toBe(
      "address_not_allowed",
    );
  });

  test("a name that does not resolve, or resolves to nothing", async () => {
    expect(await failureOf(guardedRequest(input({ resolve: resolverOf({}) })))).toBe("dns_failed");
    expect(await failureOf(guardedRequest(input({ resolve: resolverOf({ "agent.invalid": [] }) })))).toBe("dns_failed");
  });
});

describe("transport fixtures", () => {
  for (const fixture of TRANSPORT_FIXTURES) {
    test(fixture.name, async () => {
      handler = fixture.respond;
      seen.length = 0;
      const resolve = resolverOf({ "agent.invalid": [fixture.resolvesTo ?? "127.0.0.1"] });
      const reading = (async () => {
        const response = await guardedRequest(input({ resolve, allowPrivate: fixture.allowPrivate ?? true }));
        await text(response.body);
      })();
      expect(await failureOf(reading)).toBe(fixture.expected);
      // A redirect is never followed: the endpoint got one request.
      if (fixture.expected === "redirect") expect(seen).toHaveLength(1);
    });
  }

  test("the failure carries the status, never the body", async () => {
    handler = TRANSPORT_FIXTURES.find((fixture) => fixture.name === "transport/status-500-large-body")!.respond;
    const error = await guardedRequest(input({ resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }) })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GuardedHttpError);
    expect(error).toMatchObject({ failure: "unexpected_response", status: 500 });
    expect(String((error as Error).message)).not.toContain("secret-token");
  });
});

describe("hostile stream fixtures (SSE and transport layer)", () => {
  for (const fixture of HOSTILE_STREAM_FIXTURES) {
    test(fixture.name, async () => {
      handler = (_request, response) => writeBody(response, fixture.body);
      const response = await guardedRequest(
        input({ resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }), idleTimeoutMs: HOSTILE_LIMITS.idleTimeoutMs, maxBodyBytes: 16 * 1024 * 1024 }),
      );
      const data: string[] = [];
      const reading = (async () => {
        for await (const event of sseData(response.body, { maxEventBytes: HOSTILE_LIMITS.maxEventBytes })) data.push(event);
      })();
      if (fixture.expected.layer === "frames") {
        await reading;
        expect(data).toEqual(fixture.expected.data);
      } else if (fixture.expected.layer === "sse" || fixture.expected.layer === "transport") {
        await expect(reading).rejects.toMatchObject({ failure: fixture.expected.failure });
      } else {
        throw new Error(`${fixture.name}: not a stream-level fixture`);
      }
    });
  }
});

describe("time and size limits", () => {
  test("no response headers within the connect timeout", async () => {
    handler = () => {};
    const started = Date.now();
    expect(await failureOf(guardedRequest(input({ resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }), connectTimeoutMs: 150 })))).toBe(
      "connect_timeout",
    );
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("a resolver that never answers counts against the connect timeout", async () => {
    const resolve: Resolver = () => new Promise(() => {});
    expect(await failureOf(guardedRequest(input({ resolve, connectTimeoutMs: 100 })))).toBe("connect_timeout");
  });

  test("a body past the byte limit", async () => {
    handler = (_request, response) => writeBody(response, Array.from({ length: 8 }, () => sse("y".repeat(1000))));
    const reading = (async () => {
      const response = await guardedRequest(input({ resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }), maxBodyBytes: 3000 }));
      await text(response.body);
    })();
    expect(await failureOf(reading)).toBe("too_large");
  });

  test("the idle timer is paused while the reader handles a chunk", async () => {
    handler = (_request, response) => writeBody(response, [sse("1"), sse("2")]);
    const response = await guardedRequest(input({ resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }), idleTimeoutMs: 100 }));
    let count = 0;
    for await (const _chunk of response.body) {
      count += 1;
      // A slow reader is not a silent remote.
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(count).toBeGreaterThan(0);
  });

  test("aborting mid-body rejects with the abort reason and closes the connection", async () => {
    let closed!: () => void;
    const serverSawClose = new Promise<void>((resolve) => (closed = resolve));
    handler = (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(sse("first"));
      response.on("close", closed);
    };
    const controller = new AbortController();
    const response = await guardedRequest(input({ resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }), signal: controller.signal }));
    const reading = (async () => {
      for await (const _chunk of response.body) controller.abort(new Error("stopped by the owner"));
    })();
    await expect(reading).rejects.toThrow("stopped by the owner");
    await serverSawClose;
  });

  test("an aborted signal never dials", async () => {
    seen.length = 0;
    const controller = new AbortController();
    controller.abort(new Error("already stopped"));
    await expect(guardedRequest(input({ resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }), signal: controller.signal }))).rejects.toThrow(
      "already stopped",
    );
    expect(seen).toEqual([]);
  });

  test("a reader that stops reading holds the remote back (TCP backpressure, no unbounded buffer)", async () => {
    let blocked!: (written: number) => void;
    const writerBlocked = new Promise<number>((resolve) => (blocked = resolve));
    handler = (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = sse("z".repeat(16 * 1024));
      let written = 0;
      const pump = () => {
        while (written < 4096) {
          written += 1;
          if (!response.write(chunk)) {
            blocked(written);
            return;
          }
        }
        blocked(written);
      };
      pump();
    };
    const response = await guardedRequest(input({ resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }), maxBodyBytes: 1024 * 1024 * 1024 }));
    const iterator = response.body[Symbol.asyncIterator]();
    await iterator.next();
    // 4096 chunks of 16 KiB is 64 MiB: the writer must block long before that.
    expect(await writerBlocked).toBeLessThan(4096);
    await iterator.return?.();
  });
});

describe("a remote that closes before the body ended", () => {
  /**
   * Writes the first frame, waits for `sendRest` (the reader holds that chunk), then writes the
   * others and ends the socket without the end of the chunked body. Resolves `closed` once the
   * server saw the connection close: the client got the FIN and Node destroyed the response.
   */
  function closingEarly(frames: string[]) {
    let sendRest!: () => void;
    const rest = new Promise<void>((resolve) => (sendRest = resolve));
    let sawClose!: () => void;
    const closed = new Promise<void>((resolve) => (sawClose = resolve));
    handler = (_request, response) => {
      response.on("close", sawClose);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(frames[0]);
      void rest.then(async () => {
        for (const frame of frames.slice(1)) await written(response, frame);
        response.socket?.end();
      });
    };
    // After the server's close, the client's own close handlers run within one turn.
    const afterClose = closed.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
    return { sendRest, afterClose };
  }

  test("every byte received before the close is read, then the read fails disconnected", async () => {
    const frames = [sse("1"), sse("2"), sse("3")];
    const { sendRest, afterClose } = closingEarly(frames);
    const response = await guardedRequest(input({ resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }) }));
    const iterator = response.body[Symbol.asyncIterator]();
    const first = await iterator.next();
    sendRest();
    await afterClose;
    let received = Buffer.from(first.value!).toString("utf8");
    const reading = (async () => {
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) received += Buffer.from(next.value).toString("utf8");
    })();
    expect(await failureOf(reading)).toBe("disconnected");
    expect(received).toBe(frames.join(""));
  });

  test("an abort fails the read at once, whatever was received", async () => {
    const { sendRest, afterClose } = closingEarly([sse("1"), sse("2"), sse("3")]);
    const controller = new AbortController();
    const response = await guardedRequest(input({ resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }), signal: controller.signal }));
    const iterator = response.body[Symbol.asyncIterator]();
    await iterator.next();
    sendRest();
    await afterClose;
    controller.abort(new Error("stopped by the owner"));
    await expect(iterator.next()).rejects.toThrow("stopped by the owner");
  });

  test("bytes received before a reset are read, then the read fails disconnected", async () => {
    const frames = [sse("1"), sse("2"), sse("3")];
    let sendRest!: () => void;
    const rest = new Promise<void>((resolve) => (sendRest = resolve));
    handler = (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      void (async () => {
        await written(response, frames[0]!);
        await rest;
        // Handed to the kernel before the RST, so none of it is discarded as unsent.
        for (const frame of frames.slice(1)) await written(response, frame);
        response.socket?.resetAndDestroy();
      })();
    };
    // The client socket, to know when it saw the reset: Node destroys the response on its close.
    let clientSocket: Socket | undefined;
    const onSocket = (message: unknown) => (clientSocket = (message as { socket: Socket }).socket);
    diagnosticsChannel.subscribe("net.client.socket", onSocket);
    let response;
    try {
      response = await guardedRequest(input({ resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }) }));
    } finally {
      diagnosticsChannel.unsubscribe("net.client.socket", onSocket);
    }
    const closed = new Promise<void>((resolve) => clientSocket!.once("close", () => resolve()));
    const iterator = response.body[Symbol.asyncIterator]();
    // The reader holds the first chunk until the reset has been handled.
    const first = await iterator.next();
    sendRest();
    await closed;
    await new Promise<void>((resolve) => setImmediate(resolve));
    let received = Buffer.from(first.value!).toString("utf8");
    const reading = (async () => {
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) received += Buffer.from(next.value).toString("utf8");
    })();
    expect(await failureOf(reading)).toBe("disconnected");
    expect(received).toBe(frames.join(""));
  });
});
