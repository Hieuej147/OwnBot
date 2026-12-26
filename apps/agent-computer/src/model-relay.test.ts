import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openModelRelay, providerGatewayLaunch } from "./model-relay.ts";

function get(url: string, ca: string, servername?: string) {
  return new Promise<number>((resolve, reject) => {
    const req = request(url, { ca, ...(servername ? { servername } : {}) }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    req.once("error", reject).end();
  });
}

test("the Codex relay serves loopback HTTPS that only its own CA trusts", async () => {
  const relay = await openModelRelay(async () => {}, { tls: true });
  try {
    expect(relay.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
    expect(relay.ca).toContain("BEGIN CERTIFICATE");
    const origin = relay.url.slice(0, relay.url.lastIndexOf("/"));
    // Requests outside the session's nonce are still refused, now over TLS.
    expect(await get(origin + "/elsewhere", relay.ca!)).toBe(404);
    await expect(get(origin + "/", relay.ca!, "example.com")).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    // The system trust store does not know the relay CA.
    await expect(new Promise((resolve, reject) => {
      request(origin + "/", (response) => resolve(response.statusCode)).once("error", reject).end();
    })).rejects.toBeInstanceOf(Error);
  } finally {
    relay.close();
  }
});

test("Codex trusts the relay CA through CODEX_CA_CERTIFICATE and gets an HTTPS backend", async () => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-relay-home-"));
  try {
    const relay = { url: "https://127.0.0.1:4443/nonce", nonce: "nonce", ca: "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n" };
    const launch = await providerGatewayLaunch("codex", "owner_subscription", home, relay);
    expect(launch.args).toContain(`chatgpt_base_url="https://127.0.0.1:4443/nonce/backend-api/"`);
    expect(await readFile(launch.env.CODEX_CA_CERTIFICATE!, "utf8")).toBe(relay.ca);
    expect(launch.args).toContain(`shell_environment_policy.exclude=["CODEX_CA_CERTIFICATE","CODEX_REFRESH_TOKEN_URL_OVERRIDE","OPENAI_API_KEY"]`);
    // The gateway rewrites the placeholder account in JSON bodies, and the relay forwards no content-encoding.
    expect(launch.args).toContain("features.enable_request_compression=false");
    const claude = await providerGatewayLaunch("claude", "owner_subscription", home, { url: "http://127.0.0.1:1/n", nonce: "n" });
    expect(claude.env).not.toHaveProperty("CODEX_CA_CERTIFICATE");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
