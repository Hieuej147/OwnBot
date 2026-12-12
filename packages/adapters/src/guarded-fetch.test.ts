import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { createGuardedFetch } from "./guarded-fetch.ts";
import type { Resolver } from "./guarded-http.ts";
import { checkWebUrl, webHost } from "./web-url.ts";

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

let server: Server;
let port: number;
let handler: Handler = (_request, response) => response.end();
const seen: Array<{ method: string | undefined; host: string | undefined; url: string | undefined }> = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    seen.push({ method: request.method, host: request.headers.host, url: request.url });
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

afterEach(() => {
  seen.length = 0;
});

const LIMITS = { connectTimeoutMs: 2000, idleTimeoutMs: 2000, maxBodyBytes: 1024 * 1024 };

function resolverOf(names: Record<string, string[]>): Resolver {
  return async (hostname) => {
    const addresses = names[hostname];
    if (!addresses) throw new Error(`ENOTFOUND ${hostname}`);
    return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
}

const redirectTo = (response: ServerResponse, location: string, status = 302) => {
  response.writeHead(status, { location });
  response.end();
};

describe("createGuardedFetch", () => {
  const local = createGuardedFetch({ ...LIMITS, allowPrivate: true, resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }) });
  const url = () => `http://agent.invalid:${port}/x`;

  test("sends DELETE and returns the status, headers and body as a Response", async () => {
    handler = (_request, response) => {
      response.writeHead(201, { "x-one": "1", "set-cookie": ["a=1", "b=2"], "content-type": "text/plain" });
      response.end("Xin chào 🚀");
    };
    const response = await local(url(), { method: "DELETE", headers: { "x-sent": "yes" } });
    expect(seen.at(-1)?.method).toBe("DELETE");
    expect(response.status).toBe(201);
    expect(response.headers.get("x-one")).toBe("1");
    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(await response.text()).toBe("Xin chào 🚀");
  });

  test("defaults to GET and sends a string body on POST", async () => {
    let body = "";
    handler = (incoming, response) => {
      incoming.on("data", (chunk) => (body += String(chunk)));
      incoming.on("end", () => response.end());
    };
    await (await local(url())).text();
    expect(seen.at(-1)?.method).toBe("GET");
    await (await local(url(), { method: "POST", body: "{}" })).text();
    expect(body).toBe("{}");
  });

  test("sends explicitly enabled API methods", async () => {
    const fetch = createGuardedFetch({ ...LIMITS, allowPrivate: true, methods: ["PATCH"], resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }) });
    handler = (_request, response) => response.end("Updated");
    expect(await (await fetch(url(), { method: "PATCH", body: "{}" })).text()).toBe("Updated");
    expect(seen.at(-1)?.method).toBe("PATCH");
  });

  test("a status with no body gives a null body and closes the connection", async () => {
    handler = (_request, response) => {
      response.writeHead(204);
      response.end();
    };
    const response = await local(url());
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  });

  test("refuses a redirect by default and returns it only with redirect: manual", async () => {
    handler = (_request, response) => redirectTo(response, "http://elsewhere.invalid/");
    await expect(local(url())).rejects.toMatchObject({ failure: "redirect", status: 302 });
    const manual = await local(url(), { redirect: "manual" });
    expect(manual.status).toBe(302);
    expect(manual.headers.get("location")).toBe("http://elsewhere.invalid/");
  });

  test("refuses what it does not implement rather than ignoring it", async () => {
    await expect(local(new Request(url()))).rejects.toThrow(TypeError);
    await expect(local(url(), { method: "PUT" })).rejects.toThrow(TypeError);
    await expect(local(url(), { method: "POST", body: new Uint8Array(1) })).rejects.toThrow(TypeError);
    await expect(local(url(), { redirect: "follow" })).rejects.toThrow(TypeError);
    expect(seen).toEqual([]);
  });

  test("a body cancelled before its first read closes the connection", async () => {
    const closed = new Promise<void>((resolve) => {
      handler = (_request, response) => {
        response.once("close", () => resolve());
        response.writeHead(200, { "content-type": "text/plain" });
        response.write("first");
      };
    });
    const response = await local(url());
    await response.body!.cancel();
    await closed;
  });

  test("a body over the limit fails the read", async () => {
    const small = createGuardedFetch({ ...LIMITS, maxBodyBytes: 4, allowPrivate: true, resolve: resolverOf({ "agent.invalid": ["127.0.0.1"] }) });
    handler = (_request, response) => response.end("0123456789");
    const response = await small(url());
    await expect(response.text()).rejects.toMatchObject({ failure: "too_large" });
  });
});

describe("the address checks, on every address family", () => {
  test.each([
    ["loopback", "127.0.0.1"],
    ["cloud metadata", "169.254.169.254"],
    ["IPv4-mapped IPv6", "::ffff:127.0.0.1"],
    ["NAT64", "64:ff9b::7f00:1"],
    ["IPv6 loopback", "::1"],
    ["RFC 1918", "10.0.0.1"],
  ])("a name resolving to %s is refused and nothing connects", async (_name, address) => {
    const guarded = createGuardedFetch({ ...LIMITS, allowPrivate: false, resolve: resolverOf({ "x.test": [address] }) });
    await expect(guarded(`http://x.test:${port}/`)).rejects.toMatchObject({ failure: "address_not_allowed" });
    expect(seen).toEqual([]);
  });

  test("a name with one public and one private address is refused as a whole", async () => {
    const guarded = createGuardedFetch({
      ...LIMITS,
      allowPrivate: false,
      resolve: resolverOf({ "mixed.test": ["93.184.216.34", "127.0.0.1"] }),
    });
    await expect(guarded(`http://mixed.test:${port}/`)).rejects.toMatchObject({ failure: "address_not_allowed" });
    expect(seen).toEqual([]);
  });
});

describe("checkWebUrl", () => {
  test.each([
    "https://example.com/a?b=1",
    "http://example.com/",
    "http://example.com:443/",
    "https://example.com:80/",
    "https://93.184.216.34/",
    "https://bücher.example/",
  ])("accepts %s", (url) => {
    expect(checkWebUrl(url)).not.toBeNull();
  });

  test.each([
    ["not a URL", "nope"],
    ["another scheme", "file:///etc/passwd"],
    ["ftp", "ftp://example.com/"],
    ["credentials", "https://user:pw@example.com/"],
    ["another port", "https://example.com:8443/"],
    ["loopback literal", "http://127.0.0.1/"],
    ["a decimal loopback", "http://2130706433/"],
    ["a hex loopback", "http://0x7f.0.0.1/"],
    ["metadata literal", "http://169.254.169.254/latest/meta-data/"],
    ["IPv4-mapped literal", "http://[::ffff:127.0.0.1]/"],
    ["NAT64 literal", "http://[64:ff9b::7f00:1]/"],
    ["IPv6 loopback literal", "http://[::1]/"],
    ["localhost", "http://localhost/"],
    ["localhost with a dot", "http://localhost./"],
    ["a .local name", "http://printer.local/"],
    ["an .internal name", "http://metadata.google.internal/"],
    ["too long", `https://example.com/${"a".repeat(2048)}`],
  ])("refuses %s", (_name, url) => {
    expect(checkWebUrl(url)).toBeNull();
  });
});

describe("webHost", () => {
  test.each([
    ["https://Example.COM/a", "example.com"],
    ["http://example.com/a", "example.com"],
    ["http://example.com:443/a", "example.com"],
    ["https://example.com./a", "example.com"],
    ["https://bücher.example/", "xn--bcher-kva.example"],
    ["https://[2606:4700::1111]/", "[2606:4700::1111]"],
  ])("%s → %s", (url, host) => {
    expect(webHost(checkWebUrl(url)!)).toBe(host);
  });
});

describe("while a name is being resolved", () => {
  /** A guarded fetch whose resolver never settles; `resolving` holds once it was asked. */
  function stuckOnDns() {
    let asked!: () => void;
    const resolving = new Promise<void>((resolve) => (asked = resolve));
    const guarded = createGuardedFetch({
      ...LIMITS,
      connectTimeoutMs: 60_000,
      allowPrivate: false,
      resolve: () => {
        asked();
        return new Promise(() => {});
      },
    });
    return { guarded, resolving };
  }

  test("an abort rejects at once with its reason", async () => {
    const { guarded, resolving } = stuckOnDns();
    const controller = new AbortController();
    const running = guarded("http://slow.test/", { signal: controller.signal });
    await resolving;
    const reason = new Error("stopped");
    controller.abort(reason);
    await expect(running).rejects.toBe(reason);
  });

  test("a connect timeout given for the call replaces the configured one", async () => {
    const { guarded } = stuckOnDns();
    await expect(guarded("http://slow.test/", { connectTimeoutMs: 20 })).rejects.toMatchObject({ failure: "connect_timeout" });
  });
});
