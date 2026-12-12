import { normalizeDomain } from "./email-domain.ts";

/** An OAuth client of one identity provider. */
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

/**
 * This deployment uses identity providers. With none configured and OWNBOT_SINGLE_USER=true,
 * there is one fixed user and no sign-in. Invalid combinations fail at startup.
 */
export type AuthSettings =
  | { mode: "single_user"; trustedOrigins: string[] }
  | {
      mode: "providers";
      /** BETTER_AUTH_SECRET: signs session cookies and encrypts provider tokens. */
      secret: string;
      /** BETTER_AUTH_URL: the browser-facing origin the provider redirects back to. */
      baseUrl: string;
      /** Origins whose state-changing requests are accepted (TRUSTED_ORIGINS). */
      trustedOrigins: string[];
      initialAdminEmails: string[];
      /** SIGNIN_ALLOWED_EMAIL_DOMAINS, normalised (exact, IDNA); empty: no opinion. */
      allowedEmailDomains: string[];
      google?: OAuthClient;
      /** `common` (the default) admits any Microsoft account; a GUID admits one directory. */
      microsoft?: OAuthClient & { tenantId: string };
      okta?: OAuthClient & { issuer: string };
      /** A generic OpenID Connect provider (discovery, PKCE, verified id_token). */
      oidc?: OAuthClient & { issuer: string; name: string };
    };

/** Where the web app runs in development (Vite), in the three spellings a browser may send. */
const DEV_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173"];

type Environment = Record<string, string | undefined>;
type Warn = (message: { event: "auth.single_user_shared_address"; origins: string[] }) => void;

const optional = (env: Environment, name: string): string | undefined => env[name]?.trim() || undefined;
const list = (env: Environment, name: string): string[] => (env[name] ?? "").split(",").map((value) => value.trim()).filter((value) => value !== "");

function httpUrl(env: Environment, name: string): string | undefined {
  const value = optional(env, name);
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${name} must be an http(s) URL`);
  return value;
}

function origins(env: Environment): string[] | undefined {
  const named = list(env, "TRUSTED_ORIGINS");
  if (named.length === 0) return undefined;
  return named.map((value) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error("TRUSTED_ORIGINS must list origins such as https://ownbot.example.com");
    }
    if (url.origin !== value.replace(/\/$/, "")) throw new Error("TRUSTED_ORIGINS must list origins only (scheme, host, port)");
    return url.origin;
  });
}

function oauthClient(env: Environment, prefix: string): OAuthClient | undefined {
  const clientId = optional(env, `${prefix}_CLIENT_ID`);
  const clientSecret = optional(env, `${prefix}_CLIENT_SECRET`);
  if (!clientId && !clientSecret) return undefined;
  if (!clientId || !clientSecret) throw new Error(`${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET are required together`);
  return { clientId, clientSecret };
}

function withIssuer(env: Environment, prefix: string, issuerName: string): (OAuthClient & { issuer: string }) | undefined {
  const client = oauthClient(env, prefix);
  const issuer = httpUrl(env, issuerName);
  if (!client) {
    if (issuer) throw new Error(`${issuerName} is set but ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET are not`);
    return undefined;
  }
  if (!issuer) throw new Error(`${prefix} sign-in requires ${issuerName}`);
  return { ...client, issuer: issuer.replace(/\/$/, "") };
}

/**
 * Microsoft tenants that are no one directory (OpenBot config.ts namesNoDirectory): any account,
 * whose address its own tenant writes. A GUID names one directory: the deployment's own.
 */
export function namesNoDirectory(tenantId: string): boolean {
  return ["common", "organizations", "consumers"].includes(tenantId.trim().toLowerCase());
}

/** How far an address reaches (OpenBot config.ts reachOf); unreadable or unknown counts as public. */
export function reachOf(raw: string): "loopback" | "private" | "public" {
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return "public";
  }
  host = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host)) return "loopback";
  if (host.includes(":")) return /^f[cd]/.test(host) || /^fe[89ab]/.test(host) ? "private" : "public";
  const octets = host.split(".");
  if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part))) {
    const [a, b] = octets.map(Number) as [number, number];
    const privateV4 = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
    return privateV4 ? "private" : "public";
  }
  const privateName = !host.includes(".") || [".local", ".internal", ".lan", ".home.arpa"].some((suffix) => host.endsWith(suffix));
  return privateName ? "private" : "public";
}

/**
 * Reads the sign-in configuration (.env.example). A provider always wins over OWNBOT_SINGLE_USER;
 * no provider and no flag refuses to start (OpenBot dev-actor.ts singleUserEnabled), and so does
 * the flag with an address the public internet reaches. better-auth's own telemetry switches are
 * refused: nothing here reports anywhere.
 */
export function parseAuthSettings(env: Environment, warn: Warn): AuthSettings {
  for (const name of ["BETTER_AUTH_TELEMETRY", "BETTER_AUTH_TELEMETRY_ENDPOINT", "BETTER_AUTH_TELEMETRY_DEBUG"]) {
    if (optional(env, name)) throw new Error(`${name} is not supported: OwnBot sends no telemetry. Unset it.`);
  }
  const google = oauthClient(env, "GOOGLE_OAUTH");
  const microsoftClient = oauthClient(env, "MICROSOFT_OAUTH");
  const microsoft = microsoftClient ? { ...microsoftClient, tenantId: optional(env, "MICROSOFT_OAUTH_TENANT_ID") ?? "common" } : undefined;
  const okta = withIssuer(env, "OKTA_OAUTH", "OKTA_OAUTH_ISSUER");
  const oidcClient = withIssuer(env, "OIDC", "OIDC_ISSUER");
  const oidc = oidcClient ? { ...oidcClient, name: optional(env, "OIDC_NAME") ?? "Single sign-on" } : undefined;
  const secret = optional(env, "BETTER_AUTH_SECRET");
  const baseUrl = httpUrl(env, "BETTER_AUTH_URL");
  const named = origins(env);

  if (!google && !microsoft && !okta && !oidc) {
    if (env.NODE_ENV === "production") throw new Error("Production requires an identity provider.");
    if (secret || baseUrl) throw new Error("BETTER_AUTH_SECRET or BETTER_AUTH_URL is set but no identity provider is. Configure GOOGLE_OAUTH_*, MICROSOFT_OAUTH_*, OKTA_OAUTH_* or OIDC_*, or unset both.");
    if (optional(env, "OWNBOT_SINGLE_USER") !== "true") {
      throw new Error("No identity provider is configured. Set GOOGLE_OAUTH_*, MICROSOFT_OAUTH_*, OKTA_OAUTH_* or OIDC_* with BETTER_AUTH_SECRET and BETTER_AUTH_URL, or set OWNBOT_SINGLE_USER=true to run as one user with no sign-in. Refusing to start rather than serving every visitor as that user.");
    }
    const reachable = [optional(env, "OWNBOT_PUBLIC_URL"), ...(named ?? [])].filter((value): value is string => value !== undefined);
    const published = reachable.filter((value) => reachOf(value) === "public");
    if (published.length > 0) {
      throw new Error(`OWNBOT_SINGLE_USER admits every request as one user with no sign-in, so it cannot be combined with an address the public internet reaches: ${published.join(", ")}. Configure an identity provider instead.`);
    }
    const shared = reachable.filter((value) => reachOf(value) === "private");
    if (shared.length > 0) warn({ event: "auth.single_user_shared_address", origins: shared });
    // The address the app is opened at must be able to write too (a LAN address included).
    const publicOrigin = optional(env, "OWNBOT_PUBLIC_URL") ? new URL(optional(env, "OWNBOT_PUBLIC_URL")!).origin : undefined;
    return { mode: "single_user", trustedOrigins: named ?? [...new Set([...DEV_ORIGINS, ...(publicOrigin ? [publicOrigin] : [])])] };
  }

  if (!secret) throw new Error("Sign-in requires BETTER_AUTH_SECRET");
  if (secret.length < 32) throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
  if (!baseUrl) throw new Error("Sign-in requires BETTER_AUTH_URL");
  if (env.NODE_ENV === "production") {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" || url.href !== `${url.origin}/`) throw new Error("BETTER_AUTH_URL must be an https origin with NODE_ENV=production.");
  }
  const initialAdminEmails = list(env, "INITIAL_ADMIN_EMAILS");
  if (initialAdminEmails.length === 0) throw new Error("Sign-in requires INITIAL_ADMIN_EMAILS with the bootstrap owner email first");
  const namedDomains = list(env, "SIGNIN_ALLOWED_EMAIL_DOMAINS");
  const allowedEmailDomains = namedDomains.map(normalizeDomain).filter((domain): domain is string => domain !== undefined);
  if (namedDomains.length > 0 && allowedEmailDomains.length === 0) throw new Error("SIGNIN_ALLOWED_EMAIL_DOMAINS is set but names no domain. Write it as example.com,example.co.uk");
  if (allowedEmailDomains.length > 0 && microsoft && namesNoDirectory(microsoft.tenantId)) {
    throw new Error(`SIGNIN_ALLOWED_EMAIL_DOMAINS names domains, but MICROSOFT_OAUTH_TENANT_ID is "${microsoft.tenantId}", which admits accounts from any directory whose address that directory writes itself. Set your directory GUID.`);
  }
  return {
    mode: "providers",
    secret,
    baseUrl: baseUrl.replace(/\/$/, ""),
    // The Vite dev origins only while the deployment itself runs on this machine: a real address
    // trusts itself alone (each trusted origin is also a valid sign-in redirect target).
    trustedOrigins: named ?? (env.NODE_ENV !== "production" && reachOf(baseUrl) === "loopback" ? [...new Set([new URL(baseUrl).origin, ...DEV_ORIGINS])] : [new URL(baseUrl).origin]),
    initialAdminEmails,
    allowedEmailDomains,
    ...(google ? { google } : {}),
    ...(microsoft ? { microsoft } : {}),
    ...(okta ? { okta } : {}),
    ...(oidc ? { oidc } : {}),
  };
}
