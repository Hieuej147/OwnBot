import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { ENDPOINT_URL_MAX_LENGTH, checkEndpointUrl, checkRemoteAgentEndpoint, parseAllowedOrigins } from "./endpoint-url.ts";

const ALLOWED = parseAllowedOrigins("https://agent.example.com, http://localhost:8123, http://169.254.169.254");

describe("checkEndpointUrl", () => {
  test("an endpoint on an allowed origin is kept, normalized", () => {
    expect(checkEndpointUrl("https://AGENT.example.com:443/ag-ui?x=1", ALLOWED)).toEqual({
      ok: true,
      url: "https://agent.example.com/ag-ui?x=1",
    });
    expect(checkEndpointUrl("http://localhost:8123", ALLOWED)).toEqual({ ok: true, url: "http://localhost:8123/" });
  });

  test.each([
    ["not a url", "invalid_url"],
    ["ftp://agent.example.com/", "scheme_not_allowed"],
    ["file:///etc/passwd", "scheme_not_allowed"],
    ["https://user:secret@agent.example.com/", "credentials_not_allowed"],
    ["https://user@agent.example.com/", "credentials_not_allowed"],
    ["https://agent.example.com/#frag", "fragment_not_allowed"],
    ["https://agent.example.com/#", "fragment_not_allowed"],
    // Listed, but no listing reaches the metadata address.
    ["http://169.254.169.254/latest", "address_not_allowed"],
    ["http://[::ffff:169.254.169.254]/", "address_not_allowed"],
    ["http://0.0.0.0:8123/", "address_not_allowed"],
    // Same host, another scheme or port: another origin.
    ["http://agent.example.com/", "origin_not_allowed"],
    ["https://agent.example.com:8443/", "origin_not_allowed"],
    ["http://localhost:8124/", "origin_not_allowed"],
    ["https://agent.example.com.evil.test/", "origin_not_allowed"],
    ["http://127.0.0.1:8123/", "origin_not_allowed"],
    [`https://agent.example.com/${"a".repeat(ENDPOINT_URL_MAX_LENGTH)}`, "too_long"],
  ])("refuses %s (%s)", (raw, reason) => {
    expect(checkEndpointUrl(raw, ALLOWED)).toEqual({ ok: false, reason });
  });

  test("no origin is allowed when none is listed", () => {
    expect(checkEndpointUrl("https://agent.example.com/", new Set())).toEqual({ ok: false, reason: "origin_not_allowed" });
  });

  test("property: an accepted URL is http(s), on a listed origin, without credentials or fragment, and stable", () => {
    const origins = ["https://agent.example.com", "http://localhost:8123", "https://other.test"];
    fc.assert(
      fc.property(
        fc.oneof(fc.webUrl({ withFragments: true, withQueryParameters: true }), fc.string(), fc.constantFrom(...origins).chain((origin) => fc.webPath().map((path) => origin + path))),
        fc.subarray(origins),
        (raw, listed) => {
          const allowed = parseAllowedOrigins(listed.join(","));
          const verdict = checkEndpointUrl(raw, allowed);
          if (!verdict.ok) return;
          const url = new URL(verdict.url);
          expect(["http:", "https:"]).toContain(url.protocol);
          expect(allowed.has(url.origin)).toBe(true);
          expect(url.username + url.password + url.hash).toBe("");
          expect(verdict.url).not.toContain("#");
          expect(checkEndpointUrl(verdict.url, allowed)).toEqual(verdict);
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("property: a URL with credentials or a fragment is always refused, whatever is listed", () => {
    fc.assert(
      fc.property(fc.webUrl({ withFragments: true }), fc.constantFrom("user@", "user:pass@"), (raw, userinfo) => {
        const url = new URL(raw);
        const allowed = new Set([url.origin]);
        expect(checkEndpointUrl(raw.replace("://", `://${userinfo}`), allowed).ok).toBe(false);
        expect(checkEndpointUrl(`${raw}#x`, allowed).ok).toBe(false);
      }),
      { numRuns: 500 },
    );
  });
});

describe("parseAllowedOrigins", () => {
  test("unset or empty allows none; entries are trimmed and normalized", () => {
    expect([...parseAllowedOrigins(undefined)]).toEqual([]);
    expect([...parseAllowedOrigins(" , ")]).toEqual([]);
    expect([...parseAllowedOrigins(" HTTPS://Agent.Example.com:443/ ,http://[::1]:8123")]).toEqual([
      "https://agent.example.com",
      "http://[::1]:8123",
    ]);
  });

  test.each(["agent.example.com", "ftp://agent.example.com", "https://agent.example.com/path", "https://a.com?x=1", "https://a.com#", "https://u:p@a.com"])(
    "throws on %s",
    (entry) => {
      expect(() => parseAllowedOrigins(entry)).toThrow(/origin list/);
    },
  );
});

describe("checkRemoteAgentEndpoint", () => {
  const privateOrigins = parseAllowedOrigins("http://localhost:8123, http://10.0.0.5:8000");

  test("accepts any public https endpoint without an origin list, as entered in the UI", () => {
    expect(checkRemoteAgentEndpoint("https://agent.example.com/ag-ui", new Set())).toEqual({ ok: true, url: "https://agent.example.com/ag-ui" });
    expect(checkRemoteAgentEndpoint("https://203.0.113.7/run", new Set())).toEqual({ ok: true, url: "https://203.0.113.7/run" });
  });

  test("plain http and private or loopback addresses need a listed private origin", () => {
    expect(checkRemoteAgentEndpoint("http://agent.example.com/", new Set())).toEqual({ ok: false, reason: "scheme_not_allowed" });
    for (const raw of ["https://10.0.0.5/run", "https://127.0.0.1:8443/", "https://[::1]/", "https://localhost:8124/", "https://app.localhost/"]) {
      expect(checkRemoteAgentEndpoint(raw, new Set())).toEqual({ ok: false, reason: "address_not_allowed" });
    }
    expect(checkRemoteAgentEndpoint("http://localhost:8123/run", privateOrigins)).toEqual({ ok: true, url: "http://localhost:8123/run" });
    expect(checkRemoteAgentEndpoint("http://10.0.0.5:8000/run", privateOrigins).ok).toBe(true);
  });

  test("never-dialled addresses and malformed URLs stay refused even when listed", () => {
    const listed = parseAllowedOrigins("http://169.254.169.254");
    expect(checkRemoteAgentEndpoint("http://169.254.169.254/latest", listed)).toEqual({ ok: false, reason: "address_not_allowed" });
    expect(checkRemoteAgentEndpoint("https://user:pw@agent.example.com/", new Set())).toEqual({ ok: false, reason: "credentials_not_allowed" });
    expect(checkRemoteAgentEndpoint("https://agent.example.com/#x", new Set())).toEqual({ ok: false, reason: "fragment_not_allowed" });
    expect(checkRemoteAgentEndpoint("not a url", new Set())).toEqual({ ok: false, reason: "invalid_url" });
    expect(checkRemoteAgentEndpoint("ftp://agent.example.com/", new Set())).toEqual({ ok: false, reason: "scheme_not_allowed" });
  });
});
