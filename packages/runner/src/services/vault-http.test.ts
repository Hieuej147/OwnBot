import { expect, test, vi } from "vitest";
import { apiKeyCipher, createGuardedFetch } from "@ownbot/adapters";
import { API_KEY_METHODS, ApiKeyOriginSchema, defaultPolicy, SecretRequestArgsSchema, type PolicyContext, type PolicyRule } from "@ownbot/contracts";
import { decideAction } from "@ownbot/core";
import { requestWithApiKey } from "./vault-http.ts";

const origin = "https://api.example.test:8443";
const args = { name: "example", url: `${origin}/items`, method: "GET" as const };
const key = { origin, value: 'fake-"/+=:token', auth: { type: "bearer" as const } };
const signal = new AbortController().signal;

test.each([
  "https://api.example.test/items", "https://api.example.test:8444/items", "https://user@api.example.test:8443/items",
  "https://@api.example.test:8443/items", "https://API.example.test:8443/items", "https://api.example.test.:8443/items",
  "https://api.example.test:8443\\@evil.example.test/items", "http://api.example.test:8443/items",
])("rejects a nonmatching or noncanonical destination %s before the dial", async (url) => {
  const fetch = vi.fn();
  expect(await requestWithApiKey({ ...args, url }, key, signal, fetch)).toEqual({ error: "Authenticated request refused." });
  expect(fetch).not.toHaveBeenCalled();
});

test("validates exact HTTPS origins and rejects reserved and duplicate request headers", () => {
  expect(ApiKeyOriginSchema.safeParse(origin).success).toBe(true);
  expect(ApiKeyOriginSchema.safeParse(`${origin}/`).success).toBe(false);
  for (const name of ["Authorization", "HOST", "cookie", "Proxy-Authorization", "Content-Length", "Transfer-Encoding"]) {
    expect(SecretRequestArgsSchema.safeParse({ ...args, headers: { [name]: "forbidden" } }).success).toBe(false);
  }
  expect(SecretRequestArgsSchema.safeParse({ ...args, headers: { "X-Trace": "one", "x-trace": "two" } }).success).toBe(false);
});

test("refuses the configured header or a URL query containing an encoded key", async () => {
  const fetch = vi.fn();
  await expect(requestWithApiKey({ ...args, headers: { "x-aPi-kEy": "wrong" } }, {
    ...key, auth: { type: "header", name: "X-API-Key" },
  }, signal, fetch)).resolves.toMatchObject({ error: expect.any(String) });
  const query = encodeURIComponent(Buffer.from(key.value).toString("base64"));
  await expect(requestWithApiKey({ ...args, url: `${args.url}?p=${query}` }, key, signal, fetch)).resolves.toMatchObject({ error: expect.any(String) });
  expect(fetch).not.toHaveBeenCalled();
});

test("redacts echoes across chunks and from allow-listed response headers", async () => {
  const encoded = [key.value, Buffer.from(key.value).toString("base64"), Buffer.from(key.value).toString("base64url"),
    encodeURIComponent(key.value), JSON.stringify(key.value).slice(1, -1)];
  const bytes = new TextEncoder().encode(encoded.join("\n"));
  const fetch = vi.fn(async (_url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${key.value}`);
    expect(init?.redirect).toBe("error");
    return new Response(new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }), { headers: { etag: encoded[1]!, "set-cookie": "forbidden", "x-other": "forbidden" } });
  });
  const result = await requestWithApiKey(args, key, signal, fetch);
  expect(result).toEqual({ status: 200, headers: { etag: "�" }, body: "�\n�\n�\n�\n�", truncated: false });
  for (const form of encoded) expect(JSON.stringify(result)).not.toContain(form);
});

test("redacts mixed percent encoding and legal JSON escapes", async () => {
  const fetch = vi.fn(async () => new Response('fake-%22%2f%2B%3d:token\nfake-\\u0022\\/+=:token'));
  expect(await requestWithApiKey(args, key, signal, fetch)).toMatchObject({ body: "�\n�" });
});

test("injects Basic authentication, serializes form input, and redacts the entire Basic payload", async () => {
  const auth = { type: "basic" as const, username: "sample-user" };
  const encoded = Buffer.from(`${auth.username}:${key.value}`).toString("base64");
  const fetch = vi.fn(async (_url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe(`Basic ${encoded}`);
    expect(new Headers(init?.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(init?.body).toBe("query=a+b");
    return new Response(`Basic ${encoded}`);
  });
  expect(await requestWithApiKey({ ...args, method: "PATCH", body: { type: "form", value: { query: "a b" } } },
    { ...key, auth }, signal, fetch)).toMatchObject({ body: "Basic �" });
});

test("rejects redirects and hides exception messages", async () => {
  const fetch = vi.fn(async () => new Response(key.value, { status: 302, headers: { location: "https://other.example.test/" } }));
  expect(await requestWithApiKey(args, key, signal, fetch)).toEqual({ error: "Authenticated response refused." });
  expect(fetch).toHaveBeenCalledOnce();
  fetch.mockRejectedValueOnce(new Error(key.value));
  expect(await requestWithApiKey(args, key, signal, fetch)).toEqual({ error: "Authenticated request failed." });
});

test("refuses a public hostname resolving to a private address", async () => {
  const resolve = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
  const fetch = createGuardedFetch({ allowPrivate: false, connectTimeoutMs: 1000, idleTimeoutMs: 1000, maxBodyBytes: 1024, resolve });
  expect(await requestWithApiKey(args, key, signal, fetch)).toEqual({ error: "Authenticated request failed." });
  expect(resolve).toHaveBeenCalledWith("api.example.test");
});

test("keeps API methods opt-in and applies the guarded address check to PATCH", async () => {
  const resolve = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
  const options = { allowPrivate: false, connectTimeoutMs: 1000, idleTimeoutMs: 1000, maxBodyBytes: 1024, resolve };
  await expect(createGuardedFetch(options)(args.url, { method: "PATCH" })).rejects.toThrow(TypeError);
  expect(resolve).not.toHaveBeenCalled();
  await expect(createGuardedFetch({ ...options, methods: API_KEY_METHODS })(args.url, { method: "PATCH" }))
    .rejects.toMatchObject({ failure: "address_not_allowed" });
});

test("asks for every method by default and ignores allow rules without a matching key and origin", async () => {
  const context: PolicyContext = { tool: "secret_request", intent: "fetch", initiator: "person", userId: "user", botId: "bot",
    host: "api.example.test:8443", apiKey: { name: args.name, origin } };
  const allow: PolicyRule = { id: "rule", label: "Example", effect: "allow", botId: "bot", match: {} };
  const decide = (match: unknown, target = context) => decideAction({ context: target, args, mode: "always_allow",
    policy: defaultPolicy({ personalRules: [{ ...allow, match }] }) });
  for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    expect((await decideAction({ context, args: { ...args, method }, mode: "rules", policy: defaultPolicy() })).decision).toBe("ask");
  }
  expect((await decide({ tools: [context.tool] })).decision).toBe("ask");
  expect((await decide({ apiKey: { name: "other", origin } })).decision).toBe("ask");
  expect((await decide({ apiKey: { name: args.name, origin: "https://api.example.test" } })).decision).toBe("ask");
  expect((await decide({ apiKey: context.apiKey })).decision).toBe("allow");
  expect((await decide({}, { ...context, tool: "forget_secret", intent: "write" })).decision).toBe("ask");
});

test("binds sealed bytes to the owner, destination, and cipher purpose", async () => {
  const cipher = apiKeyCipher("test-only passphrase");
  const metadata = { userId: "user", botId: "bot", id: "key", name: args.name, origin, auth: key.auth };
  const ciphertext = await cipher.seal(metadata, key.value);
  expect(ciphertext).not.toContain(key.value);
  expect(await cipher.open({ ...metadata, ciphertext })).toBe(key.value);
  await expect(cipher.open({ ...metadata, ciphertext, origin: "https://another.example.test" })).rejects.toMatchObject({ code: "secrets_unavailable" });
  await expect(apiKeyCipher("wrong passphrase").open({ ...metadata, ciphertext })).rejects.toMatchObject({ code: "secrets_unavailable" });
});
