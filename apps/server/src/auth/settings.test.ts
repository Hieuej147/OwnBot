import { describe, expect, test, vi } from "vitest";
import { emailDomainAllowed, normalizeDomain } from "./email-domain.ts";
import { parseAuthSettings, reachOf } from "./settings.ts";

const SECRET = "s".repeat(32);
const GOOGLE = { GOOGLE_OAUTH_CLIENT_ID: "id", GOOGLE_OAUTH_CLIENT_SECRET: "secret" };
const SIGN_IN = { ...GOOGLE, BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: "http://localhost:5173", INITIAL_ADMIN_EMAILS: "admin@example.com" };
const parse = (env: Record<string, string>, warn = vi.fn()) => parseAuthSettings(env, warn);

describe("identity-provider and single-user settings", () => {
  test("no provider and no flag refuses to start; the flag gives the single-user mode", () => {
    expect(() => parse({})).toThrow(/No identity provider is configured/);
    expect(() => parse({ OWNBOT_SINGLE_USER: "1" })).toThrow(/No identity provider/);
    expect(parse({ OWNBOT_SINGLE_USER: "true" })).toEqual({ mode: "single_user", trustedOrigins: ["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173"] });
  });

  test("a provider always wins over OWNBOT_SINGLE_USER", () => {
    expect(parse({ ...SIGN_IN, OWNBOT_SINGLE_USER: "true" }).mode).toBe("providers");
  });

  test("production requires an identity provider even on loopback", () => {
    expect(() => parse({ NODE_ENV: "production", OWNBOT_SINGLE_USER: "true" })).toThrow(/Production requires an identity provider/);
  });

  test("single-user with a public address refuses to start; a private one is said out loud; loopback is quiet", () => {
    expect(() => parse({ OWNBOT_SINGLE_USER: "true", OWNBOT_PUBLIC_URL: "https://ownbot.example.com/" })).toThrow(/public internet/);
    expect(() => parse({ OWNBOT_SINGLE_USER: "true", TRUSTED_ORIGINS: "https://ownbot.example.com" })).toThrow(/public internet/);
    const warn = vi.fn();
    expect(parse({ OWNBOT_SINGLE_USER: "true", OWNBOT_PUBLIC_URL: "http://192.168.1.10:5173/" }, warn).mode).toBe("single_user");
    expect(warn).toHaveBeenCalledWith({ event: "auth.single_user_shared_address", origins: ["http://192.168.1.10:5173/"] });
    const quiet = vi.fn();
    parse({ OWNBOT_SINGLE_USER: "true", OWNBOT_PUBLIC_URL: "http://localhost:5173/" }, quiet);
    expect(quiet).not.toHaveBeenCalled();
  });

  test("a provider needs a secret of 32+ characters, a base URL and INITIAL_ADMIN_EMAILS; https in production", () => {
    expect(() => parse({ ...SIGN_IN, BETTER_AUTH_SECRET: "" })).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => parse({ ...SIGN_IN, BETTER_AUTH_SECRET: "short" })).toThrow(/at least 32/);
    expect(() => parse({ ...SIGN_IN, BETTER_AUTH_URL: "" })).toThrow(/BETTER_AUTH_URL/);
    expect(() => parse({ ...SIGN_IN, INITIAL_ADMIN_EMAILS: " , " })).toThrow(/INITIAL_ADMIN_EMAILS/);
    expect(() => parse({ ...SIGN_IN, NODE_ENV: "production" })).toThrow(/https/);
    expect(() => parse({ ...SIGN_IN, NODE_ENV: "production", BETTER_AUTH_URL: "https://ownbot.example.com/path" })).toThrow(/https origin/);
    expect(parse({ ...SIGN_IN, NODE_ENV: "production", BETTER_AUTH_URL: "https://ownbot.example.com" }).mode).toBe("providers");
    expect(() => parse({ BETTER_AUTH_SECRET: SECRET, OWNBOT_SINGLE_USER: "true" })).toThrow(/no identity provider is/);
  });

  test("half a provider refuses to start; Okta and OIDC need their issuer", () => {
    expect(() => parse({ ...SIGN_IN, GOOGLE_OAUTH_CLIENT_SECRET: "" })).toThrow(/required together/);
    expect(() => parse({ ...SIGN_IN, OKTA_OAUTH_CLIENT_ID: "a", OKTA_OAUTH_CLIENT_SECRET: "b" })).toThrow(/OKTA_OAUTH_ISSUER/);
    expect(() => parse({ ...SIGN_IN, OIDC_ISSUER: "https://idp.example.com" })).toThrow(/OIDC_CLIENT_ID/);
    const settings = parse({ ...SIGN_IN, OIDC_ISSUER: "https://idp.example.com/", OIDC_CLIENT_ID: "a", OIDC_CLIENT_SECRET: "b" });
    expect(settings).toMatchObject({ oidc: { issuer: "https://idp.example.com", name: "Single sign-on" } });
  });

  test("better-auth's telemetry switches refuse to start: nothing reports anywhere", () => {
    for (const name of ["BETTER_AUTH_TELEMETRY", "BETTER_AUTH_TELEMETRY_ENDPOINT", "BETTER_AUTH_TELEMETRY_DEBUG"]) {
      expect(() => parse({ ...SIGN_IN, [name]: "true" })).toThrow(/telemetry/);
      expect(() => parse({ OWNBOT_SINGLE_USER: "true", [name]: "1" })).toThrow(/telemetry/);
    }
  });

  test("SIGNIN_ALLOWED_EMAIL_DOMAINS is normalised; a list naming nothing, or one with a multi-tenant Microsoft, refuses to start", () => {
    expect(parse({ ...SIGN_IN, SIGNIN_ALLOWED_EMAIL_DOMAINS: "@Example.COM., bücher.example" })).toMatchObject({ allowedEmailDomains: ["example.com", "xn--bcher-kva.example"] });
    expect(() => parse({ ...SIGN_IN, SIGNIN_ALLOWED_EMAIL_DOMAINS: "@, ." })).toThrow(/names no domain/);
    const microsoft = { ...SIGN_IN, MICROSOFT_OAUTH_CLIENT_ID: "a", MICROSOFT_OAUTH_CLIENT_SECRET: "b", SIGNIN_ALLOWED_EMAIL_DOMAINS: "example.com" };
    expect(() => parse(microsoft)).toThrow(/MICROSOFT_OAUTH_TENANT_ID/);
    expect(parse({ ...microsoft, MICROSOFT_OAUTH_TENANT_ID: "4f1a6c4e-0000-4000-8000-000000000000" }).mode).toBe("providers");
  });

  test("trusted origins: TRUSTED_ORIGINS names origins only; the default is BETTER_AUTH_URL (and the Vite origins on loopback)", () => {
    expect(parse({ ...SIGN_IN, BETTER_AUTH_URL: "https://ownbot.example.com" })).toMatchObject({ trustedOrigins: ["https://ownbot.example.com"] });
    expect(parse({ ...SIGN_IN, TRUSTED_ORIGINS: "https://a.example.com, https://b.example.com/" })).toMatchObject({ trustedOrigins: ["https://a.example.com", "https://b.example.com"] });
    expect(() => parse({ ...SIGN_IN, TRUSTED_ORIGINS: "https://a.example.com/path" })).toThrow(/origins only/);
  });

  test("review 4: single-user on a LAN address trusts that address's origin (else every write from it is 403)", () => {
    expect(parse({ OWNBOT_SINGLE_USER: "true", OWNBOT_PUBLIC_URL: "http://192.168.1.10:5173/" })).toMatchObject({ trustedOrigins: expect.arrayContaining(["http://192.168.1.10:5173"]) });
  });

  test("review 5: a deployment on a real address does not trust the Vite dev origins by default", () => {
    const production = parse({ ...SIGN_IN, NODE_ENV: "production", BETTER_AUTH_URL: "https://ownbot.example.com" });
    expect(production).toMatchObject({ trustedOrigins: ["https://ownbot.example.com"] });
    expect(parse({ ...SIGN_IN, BETTER_AUTH_URL: "http://localhost:5173" })).toMatchObject({ trustedOrigins: ["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173"] });
  });

  test("reachOf: loopback, private (LAN, CGNAT, mDNS, ULA) and public; unreadable counts as public", () => {
    expect(["http://localhost:5173", "http://127.0.0.1", "http://[::1]:3000"].map(reachOf)).toEqual(["loopback", "loopback", "loopback"]);
    expect(["http://10.0.0.5", "http://192.168.1.10", "http://100.64.1.1", "http://ownbot.local", "http://nas", "http://[fd00::1]"].map(reachOf)).toEqual(Array(6).fill("private"));
    expect(["https://ownbot.example.com", "http://8.8.8.8", "not a url"].map(reachOf)).toEqual(["public", "public", "public"]);
  });
});

describe("email domain allowlist (exact, IDNA)", () => {
  test("exact domains only, case and IDNA folded; an empty list admits everybody", () => {
    expect(emailDomainAllowed("a@Example.com", ["example.com"])).toBe(true);
    expect(emailDomainAllowed("a@sub.example.com", ["example.com"])).toBe(false);
    expect(emailDomainAllowed("a@evil-example.com", ["example.com"])).toBe(false);
    expect(emailDomainAllowed("a@bücher.example", ["xn--bcher-kva.example"])).toBe(true);
    expect(emailDomainAllowed("anyone@anywhere.test", [])).toBe(true);
  });

  test("not an address once a list exists: refused; a second unquoted @ is not read as the last domain", () => {
    expect(emailDomainAllowed(undefined, ["example.com"])).toBe(false);
    expect(emailDomainAllowed("nobody", ["example.com"])).toBe(false);
    expect(emailDomainAllowed("attacker@evil.test@example.com", ["example.com"])).toBe(false);
    expect(emailDomainAllowed('"a@b"@example.com', ["example.com"])).toBe(true);
    expect(normalizeDomain(" @Example.COM. ")).toBe("example.com");
  });
});
