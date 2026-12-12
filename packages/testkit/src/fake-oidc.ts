import { createHash, randomUUID } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

/** Who the next sign-in is, as the provider vouches for them. */
export interface FakeOidcUser {
  sub: string;
  email: string;
  emailVerified?: boolean;
  name?: string;
}

/** Ways the next id_token or code is wrong, for the tests of what the relying party refuses. */
export type FakeOidcFault = "wrong_issuer" | "wrong_nonce" | "foreign_key" | "wrong_audience" | "pkce_mismatch";

interface PendingCode {
  user: FakeOidcUser;
  challenge: string | null;
  nonce: string | null;
  redirectUri: string;
  fault: FakeOidcFault | undefined;
}

export interface FakeOidcProvider {
  /** The issuer, e.g. http://127.0.0.1:PORT (discovery at /.well-known/openid-configuration). */
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** The next person to sign in, and an optional fault in what the provider answers. */
  next(user: FakeOidcUser, fault?: FakeOidcFault): void;
  /** Every request the provider received, by path (method + pathname), in order. */
  requests: string[];
  /** Token requests whose code_verifier matched the authorize request's S256 challenge. */
  pkceVerified: number;
  close(): Promise<void>;
}

const base64url = (value: Buffer) => value.toString("base64url");

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  return body;
}

/**
 * A local OpenID Connect provider for tests: discovery, an authorize endpoint
 * that answers at once with a code for `next()`'s person, a token endpoint that checks the client
 * secret and the PKCE verifier and returns an RS256 id_token carrying the request's nonce, and the
 * JWKS. Never a real identity provider; listens on 127.0.0.1 only.
 */
export async function startFakeOidcProvider(options: { clientId?: string; clientSecret?: string } = {}): Promise<FakeOidcProvider> {
  const clientId = options.clientId ?? "ownbot-test-oidc-client";
  const clientSecret = options.clientSecret ?? "ownbot-test-oidc-client-secret";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const foreign = await generateKeyPair("RS256");
  const kid = "fake-oidc-key";
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  const codes = new Map<string, PendingCode>();
  let nextUser: { user: FakeOidcUser; fault: FakeOidcFault | undefined } | undefined;
  const requests: string[] = [];
  let pkceVerified = 0;
  let issuer = "";

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    requests.push(`${req.method} ${url.pathname}`);
    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      return json(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (req.method === "GET" && url.pathname === "/jwks") return json(res, 200, { keys: [jwk] });
    if (req.method === "GET" && url.pathname === "/authorize") {
      if (!nextUser || url.searchParams.get("client_id") !== clientId) return json(res, 400, { error: "invalid_request" });
      const code = randomUUID();
      const method = url.searchParams.get("code_challenge_method");
      codes.set(code, {
        user: nextUser.user,
        fault: nextUser.fault,
        challenge: method === "S256" ? url.searchParams.get("code_challenge") : null,
        nonce: url.searchParams.get("nonce"),
        redirectUri: url.searchParams.get("redirect_uri") ?? "",
      });
      nextUser = undefined;
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const form = new URLSearchParams(await readBody(req));
      const basic = req.headers.authorization?.startsWith("Basic ") ? Buffer.from(req.headers.authorization.slice(6), "base64").toString().split(":") : undefined;
      const id = form.get("client_id") ?? (basic ? decodeURIComponent(basic[0]!) : undefined);
      const secret = form.get("client_secret") ?? (basic ? decodeURIComponent(basic[1] ?? "") : undefined);
      if (id !== clientId || secret !== clientSecret) return json(res, 401, { error: "invalid_client" });
      const pending = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      if (!pending || form.get("redirect_uri") !== pending.redirectUri) return json(res, 400, { error: "invalid_grant" });
      const verifier = form.get("code_verifier");
      const expected = pending.fault === "pkce_mismatch" ? "a-challenge-no-verifier-matches" : pending.challenge;
      if (!verifier || !expected || base64url(createHash("sha256").update(verifier).digest()) !== expected) return json(res, 400, { error: "invalid_grant" });
      pkceVerified += 1;
      const { user, fault } = pending;
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({
        email: user.email,
        email_verified: user.emailVerified ?? true,
        ...(user.name ? { name: user.name } : {}),
        ...(pending.nonce ? { nonce: fault === "wrong_nonce" ? "not-the-request-nonce" : pending.nonce } : {}),
      })
        .setProtectedHeader({ alg: "RS256", kid })
        .setIssuer(fault === "wrong_issuer" ? "https://somebody-else.example" : issuer)
        .setAudience(fault === "wrong_audience" ? "another-client" : clientId)
        .setSubject(user.sub)
        .setIssuedAt(now)
        .setExpirationTime(now + 300)
        .sign(fault === "foreign_key" ? foreign.privateKey : privateKey);
      return json(res, 200, { access_token: `access-${randomUUID()}`, token_type: "Bearer", expires_in: 300, id_token: idToken });
    }
    json(res, 404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    issuer,
    clientId,
    clientSecret,
    next(user, fault) {
      nextUser = { user, fault };
    },
    requests,
    get pkceVerified() {
      return pkceVerified;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
