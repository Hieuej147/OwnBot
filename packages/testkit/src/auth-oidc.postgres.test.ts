import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { HostInviteCreatedSchema, MeResponseSchema, ThreadHistoryResponseSchema } from "@ownbot/contracts";
import {
  accounts, appendMessages, auditEvents, createBot, createThread, DEV_USER_EMAIL, DEV_USER_ID, ensureSingleUser,
  prepareLocalOwnerSignIn, revokedAccess, users,
} from "@ownbot/db";
import { type AuthSettings, createAppAuth, oidcAccountSubject } from "@ownbot/server";
import { type FakeOidcFault, type FakeOidcProvider, type FakeOidcUser, startFakeOidcProvider } from "./fake-oidc.ts";
import { type AgentHarness, asUser, createAgentHarness, signInAs } from "./harness.ts";
import { TEST_AUTH_SECRET, TEST_ORIGIN } from "./test-auth-env.ts";

/**
 * A local fake OpenID Connect provider checks that traffic stays with the configured provider at
 * startup and sign-in. Tests cover validation of state, PKCE, nonce, issuer, audience and signature,
 * and cover issuer-scoped accounts, cookie flags, immediate session invalidation on sign-out or
 * revocation, the domain allowlist, and INITIAL_ADMIN_EMAILS.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
const ADMIN = "boss@example.com";

type ProviderSettings = Extract<AuthSettings, { mode: "providers" }>;

describe.skipIf(!enabled)("sign-in through an OpenID Connect provider", () => {
  let oidc: FakeOidcProvider;
  let okta: FakeOidcProvider;
  const harnesses: AgentHarness[] = [];
  let scratch: ScratchDatabase;
  let ownerCookie: string;
  const ownerIdentity = { sub: "host-owner", email: ADMIN };
  const outbound: string[] = [];

  const settings = (extra: Partial<ProviderSettings> = {}): ProviderSettings => ({
    mode: "providers",
    secret: TEST_AUTH_SECRET,
    baseUrl: TEST_ORIGIN,
    trustedOrigins: [TEST_ORIGIN],
    initialAdminEmails: [ADMIN],
    allowedEmailDomains: [],
    oidc: { clientId: oidc.clientId, clientSecret: oidc.clientSecret, issuer: oidc.issuer, name: "Test SSO" },
    ...extra,
  });

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
    oidc = await startFakeOidcProvider();
    okta = await startFakeOidcProvider({ clientId: "okta-client", clientSecret: "okta-client-secret" });
    // Record outbound requests to check that discovery and sign-in only contact configured providers.
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      outbound.push(input instanceof Request ? input.url : String(input));
      return real(input, init);
    });
  });

  afterEach(() => {
    outbound.length = 0;
  });

  afterAll(async () => {
    vi.unstubAllGlobals();

    for (const harness of harnesses) await harness.close();
    await oidc?.close();
    await okta?.close();
    await scratch?.drop();
  });

  function appWith(provider: ProviderSettings): AgentHarness {
    const harness = createAgentHarness({ database: scratch.handle, auth: (db) => createAppAuth(db, provider) });
    harnesses.push(harness);
    return harness;
  }

  const cookiesOf = (response: Response) => response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]!);

  /**
   * The browser's round trip: start the sign-in, follow the provider's redirect back to the
   * callback with the cookies the start set. `tamperState` changes the state the provider echoes.
   */
  async function signIn(
    harness: AgentHarness,
    user: FakeOidcUser,
    options: { providerId?: "oidc" | "okta"; fault?: FakeOidcFault; tamperState?: boolean; errorCallbackURL?: string } = {},
  ): Promise<{ session: string | undefined; setCookie: string[]; location: string | null }> {
    const provider = options.providerId === "okta" ? okta : oidc;
    provider.next(user, options.fault);
    const start = await harness.app.request("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json", origin: TEST_ORIGIN },
      body: JSON.stringify({ provider: options.providerId ?? "oidc", callbackURL: `${TEST_ORIGIN}/`, errorCallbackURL: options.errorCallbackURL ?? `${TEST_ORIGIN}/sign-in` }),
    });
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    const jar = cookiesOf(start).join("; ");
    const authorize = await fetch(url, { redirect: "manual" });
    const back = new URL(authorize.headers.get("location")!);
    if (options.tamperState) back.searchParams.set("state", "a-state-nobody-issued");
    const callback = await harness.app.request(`${back.pathname}${back.search}`, { headers: { cookie: jar } });
    const setCookie = callback.headers.getSetCookie();
    const session = setCookie.find((cookie) => /^(__Secure-)?ownbot\.session_token=/.test(cookie) && !/Max-Age=0/i.test(cookie));
    return { session: session?.split(";")[0], setCookie, location: callback.headers.get("location") };
  }

  const me = async (harness: AgentHarness, cookie: string) => harness.app.request("/api/me", { headers: { cookie } });
  async function signedIn(harness: AgentHarness, cookie: string | undefined) {
    expect(cookie).toBeDefined();
    const response = await me(harness, cookie!);
    expect(response.status).toBe(200);
    const { user } = MeResponseSchema.parse(await response.json());
    return user;
  }
  const person = (tag: string, domain = "example.com"): FakeOidcUser => ({ sub: `sub-${tag}-${crypto.randomUUID()}`, email: `${tag}-${crypto.randomUUID().slice(0, 8)}@${domain}` });
  const userByEmail = async (harness: AgentHarness, email: string) => (await harness.db.select().from(users).where(eq(users.email, email.toLowerCase())))[0];

  async function invitedSignIn(harness: AgentHarness, who: FakeOidcUser, providerId?: "oidc" | "okta") {
    const invite = await harness.app.request("/api/admin/invitations", {
      method: "POST", headers: { cookie: ownerCookie, origin: TEST_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ email: who.email, role: "member" }),
    });
    expect(invite.status).toBe(201);
    const { code } = HostInviteCreatedSchema.parse(await invite.json());
    const signInResult = await signIn(harness, who, { providerId });
    expect(signInResult.session).toBeDefined();
    expect((await me(harness, signInResult.session!)).status).toBe(403);
    const accept = () => harness.app.request("/api/invitations/accept", {
      method: "POST", headers: { cookie: signInResult.session!, origin: TEST_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const concurrent = await Promise.all([accept(), accept()]);
    expect(concurrent.map(({ status }) => status).sort()).toEqual([204, 404]);
    return signInResult;
  }

  test("a verified configured identity bootstraps the owner once through an issuer-keyed account", async () => {
    const harness = appWith(settings());
    const openSignUp = await harness.app.request("/api/auth/sign-up/email", {
      method: "POST", headers: { origin: TEST_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ email: ADMIN, name: "Owner", password: "test-only-password" }),
    });
    expect(openSignUp.status).toBe(404);
    expect(await userByEmail(harness, ADMIN)).toBeUndefined();
    const { session, location } = await signIn(harness, ownerIdentity);
    expect(location).toBe(`${TEST_ORIGIN}/`);
    const user = await signedIn(harness, session);
    ownerCookie = session!;
    expect(user).toMatchObject({ email: ADMIN, role: "owner" });
    const [account] = await harness.db.select().from(accounts).where(eq(accounts.userId, user.id));
    expect(account).toMatchObject({ providerId: "oidc", accountId: oidcAccountSubject(oidc.issuer, ownerIdentity.sub), password: null });
    expect(oidc.pkceVerified).toBeGreaterThan(0);
    expect(outbound.length).toBeGreaterThan(0);
    for (const url of outbound) expect(url.startsWith(`${oidc.issuer}/`)).toBe(true);

    await signedIn(harness, (await signIn(harness, ownerIdentity)).session);
    const audit = await harness.db.select().from(auditEvents).where(eq(auditEvents.eventType, "person.owner_bootstrapped"));
    expect(audit).toHaveLength(1);
    const stranger = person("new-owner");
    const changedConfig = appWith(settings({ initialAdminEmails: [stranger.email] }));
    const fragment = `#invite=${"a".repeat(43)}`;
    const refused = await signIn(changedConfig, stranger, { errorCallbackURL: `${TEST_ORIGIN}/${fragment}` });
    expect(refused.session).toBeUndefined();
    expect(refused.location).not.toBeNull();
    const returnUrl = new URL(refused.location!);
    expect(returnUrl.searchParams.get("error")).toBe("invitation_required");
    expect(returnUrl.hash).toBe(fragment);
    expect(await userByEmail(harness, stranger.email)).toBeUndefined();
  });

  test("switching a local host to OIDC preserves its owner UUID and private history", async () => {
    const local = await createScratchDatabase();
    const { db } = local.handle;
    const apps: AgentHarness[] = [];
    const open = (authSettings: AuthSettings) => {
      const harness = createAgentHarness({ database: local.handle, auth: (db) => createAppAuth(db, authSettings) });
      apps.push(harness);
      return harness;
    };
    try {
      await migrate(db, { migrationsFolder });
      await ensureSingleUser(db);
      const oldApp = open({ mode: "single_user", trustedOrigins: [TEST_ORIGIN] });
      expect((await signedIn(oldApp, "")).id).toBe(DEV_USER_ID);
      const bot = await createBot(db, { userId: DEV_USER_ID, name: "Local agent" });
      const thread = await createThread(db, { userId: DEV_USER_ID, botId: bot.id });
      await appendMessages(db, {
        threadId: thread.id, userId: DEV_USER_ID, parentId: null, createdAt: new Date(),
        messages: [{ id: "local-message", role: "user", content: { text: "Keep my local chat" } }],
      });
      await signInAs(db, DEV_USER_ID, "owner");
      const oldCookie = asUser(DEV_USER_ID).cookie!;

      await db.insert(users).values({ email: ADMIN });
      await expect(prepareLocalOwnerSignIn(db, ADMIN)).rejects.toThrow("belongs to another user");
      expect((await signedIn(oldApp, "")).email).toBe(DEV_USER_EMAIL);
      await db.delete(users).where(eq(users.email, ADMIN));

      await prepareLocalOwnerSignIn(db, ADMIN.toUpperCase());
      const providerApp = open(settings());
      expect((await me(oldApp, "")).status).toBe(401);
      expect((await me(providerApp, oldCookie)).status).toBe(401);
      expect((await signIn(providerApp, person("wrong-address"))).session).toBeUndefined();
      expect((await signIn(providerApp, { ...ownerIdentity, emailVerified: false })).session).toBeUndefined();

      const verified = await signIn(providerApp, ownerIdentity);
      expect(await signedIn(providerApp, verified.session)).toMatchObject({ id: DEV_USER_ID, email: ADMIN, role: "owner" });
      const history = await providerApp.app.request(`/api/threads/${thread.id}/messages`, { headers: { cookie: verified.session! } });
      expect(history.status).toBe(200);
      expect(ThreadHistoryResponseSchema.parse(await history.json()).messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "local-message", content: "Keep my local chat" }),
      ]));
      expect((await signIn(providerApp, { ...ownerIdentity, sub: "second-subject" })).session).toBeUndefined();
      await expect(db.insert(accounts).values({ userId: DEV_USER_ID, providerId: "okta", accountId: "second-identity" })).rejects.toThrow();

      const changedEmail = person("changed-bootstrap").email;
      await prepareLocalOwnerSignIn(db, changedEmail);
      const restarted = open(settings({ initialAdminEmails: [changedEmail] }));
      expect((await signedIn(restarted, (await signIn(restarted, ownerIdentity)).session)).id).toBe(DEV_USER_ID);
      expect((await signIn(restarted, { sub: "new-owner", email: changedEmail })).session).toBeUndefined();
      await expect(ensureSingleUser(db)).rejects.toThrow("signed-in owner");
      const trail = await db.select().from(auditEvents).where(eq(auditEvents.eventType, "person.owner_identity_linked"));
      expect(trail.map(({ userId, target }) => ({ userId, target }))).toEqual([
        { userId: DEV_USER_ID, target: { personId: DEV_USER_ID, role: "owner" } },
      ]);
    } finally {
      for (const harness of apps) await harness.close();
      await local.drop();
    }
  });

  test("with Google configured, start-up and the start of a sign-in send no request at all", async () => {
    const harness = createAgentHarness();
    harnesses.push(harness);
    expect((await harness.app.request("/api/auth-config")).status).toBe(200);
    const start = await harness.app.request("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json", origin: TEST_ORIGIN },
      body: JSON.stringify({ provider: "google", callbackURL: `${TEST_ORIGIN}/` }),
    });
    expect(start.status).toBe(200);
    expect(new URL(((await start.json()) as { url: string }).url).searchParams.get("code_challenge_method")).toBe("S256");
    expect(outbound).toEqual([]);
  });

  test.each<FakeOidcFault>(["wrong_issuer", "wrong_audience", "wrong_nonce", "foreign_key", "pkce_mismatch"])("%s → no session, nobody created", async (fault) => {
    const harness = appWith(settings());
    const who = person(fault);
    const { session, location } = await signIn(harness, who, { fault });
    expect(session).toBeUndefined();
    expect(location?.startsWith(`${TEST_ORIGIN}/sign-in?error=`)).toBe(true);
    expect(await userByEmail(harness, who.email)).toBeUndefined();
  });

  test("a callback whose state was not issued for this browser → no session", async () => {
    const harness = appWith(settings());
    const who = person("state");
    const { session, location } = await signIn(harness, who, { tamperState: true });
    expect(session).toBeUndefined();
    expect(location).toContain("error=");
    expect(await userByEmail(harness, who.email)).toBeUndefined();
  });

  test("the same subject at two issuers is two accounts, never merged", async () => {
    const harness = appWith(settings({ okta: { clientId: okta.clientId, clientSecret: okta.clientSecret, issuer: okta.issuer } }));
    const sub = `shared-${crypto.randomUUID()}`;
    const atOidc = await signedIn(harness, (await invitedSignIn(harness, { sub, email: `a-${sub}@example.com` })).session);
    const atOkta = await signedIn(harness, (await invitedSignIn(harness, { sub, email: `b-${sub}@example.com` }, "okta")).session);
    expect(atOkta.id).not.toBe(atOidc.id);
    const keys = await harness.db.select({ providerId: accounts.providerId, accountId: accounts.accountId }).from(accounts).where(eq(accounts.userId, atOkta.id));
    expect(keys).toEqual([{ providerId: "okta", accountId: oidcAccountSubject(okta.issuer, sub) }]);
  });

  test("the session cookie is HttpOnly, SameSite=Lax, Path=/; Secure with the __Secure- prefix on https", async () => {
    const plain = await signIn(appWith(settings()), ownerIdentity);
    const plainCookie = plain.setCookie.find((cookie) => cookie.startsWith("ownbot.session_token="))!;
    expect(plainCookie).toMatch(/; HttpOnly/i);
    expect(plainCookie).toMatch(/; SameSite=Lax/i);
    expect(plainCookie).toMatch(/; Path=\//i);
    expect(plainCookie).not.toMatch(/; Secure/i);

    const secure = await signIn(appWith(settings({ baseUrl: "https://ownbot.example.com", trustedOrigins: [TEST_ORIGIN] })), ownerIdentity);
    const secureCookie = secure.setCookie.find((cookie) => cookie.startsWith("__Secure-ownbot.session_token="));
    expect(secureCookie).toBeDefined();
    expect(secureCookie).toMatch(/; Secure/i);
    expect(secureCookie).toMatch(/; HttpOnly/i);
  });

  test("SIGNIN_ALLOWED_EMAIL_DOMAINS: another domain gets no session and no account; an allowed one in any case does", async () => {
    const harness = appWith(settings({ allowedEmailDomains: ["example.com"] }));
    const outsider = person("outsider", "example.org");
    expect((await signIn(harness, outsider)).session).toBeUndefined();
    expect(await userByEmail(harness, outsider.email)).toBeUndefined();
    const lookalike = person("lookalike", "evil-example.com");
    expect((await signIn(harness, lookalike)).session).toBeUndefined();
    const insider = { ...person("insider"), email: `Insider-${crypto.randomUUID().slice(0, 8)}@EXAMPLE.com` };
    expect((await signedIn(harness, (await invitedSignIn(harness, insider)).session)).role).toBe("member");
  });

  test("refuses an unverified email without creating a person", async () => {
    const unverified = { ...person("unverified"), emailVerified: false };
    const harness = appWith(settings());
    const invited = await harness.app.request("/api/admin/invitations", {
      method: "POST", headers: { cookie: ownerCookie, origin: TEST_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ email: unverified.email, role: "member" }),
    });
    expect(invited.status).toBe(201);
    expect((await signIn(harness, unverified)).session).toBeUndefined();
    expect(await userByEmail(harness, unverified.email)).toBeUndefined();
  });

  test("review 3: a session that outlived its person's removal (a sign-in racing the revoke) is refused on its next request", async () => {
    const harness = appWith(settings());
    const who = person("racer");
    const { session } = await invitedSignIn(harness, who);
    const user = await signedIn(harness, session);
    // The revoke committed after this session's admit check and before its insert: the deny-list row exists, the session too.
    await harness.db.insert(revokedAccess).values({ email: who.email.toLowerCase(), revokedBy: user.id });
    expect((await me(harness, session!)).status).toBe(401);
  });

  test("sign-out ends the session at once (no cookie cache)", async () => {
    const harness = appWith(settings());
    const { session } = await invitedSignIn(harness, person("leaver"));
    await signedIn(harness, session);
    const out = await harness.app.request("/api/auth/sign-out", { method: "POST", headers: { cookie: session!, origin: TEST_ORIGIN } });
    expect(out.status).toBe(200);
    expect((await me(harness, session!)).status).toBe(401);
  });

  test("an admin removes a person: their session is out now and they cannot sign in again; nobody else may", async () => {
    const harness = appWith(settings());
    const admin = await signIn(harness, ownerIdentity);
    const adminUser = await signedIn(harness, admin.session);
    const victim = person("victim");
    const theirs = await invitedSignIn(harness, victim);
    const victimUser = await signedIn(harness, theirs.session);
    const revoke = (cookie: string, userId: string) => harness.app.request(`/api/admin/people/${userId}/revoke`, { method: "POST", headers: { cookie, origin: TEST_ORIGIN } });

    expect((await revoke(theirs.session!, adminUser.id)).status).toBe(404);
    expect((await revoke(admin.session!, adminUser.id)).status).toBe(409);
    expect((await revoke(admin.session!, crypto.randomUUID())).status).toBe(404);
    expect((await revoke(admin.session!, victimUser.id)).status).toBe(204);
    expect((await me(harness, theirs.session!)).status).toBe(401);
    expect((await signIn(harness, victim)).session).toBeUndefined();
    // The admin is unaffected.
    expect((await me(harness, admin.session!)).status).toBe(200);
    const [row] = await harness.db.select().from(users).where(and(eq(users.id, victimUser.id)));
    expect(row).toBeDefined();
    // The trail: their sign-in, the removal by the admin, their refused sign-in; never an address.
    const trail = (await harness.db.select().from(auditEvents).where(sql`${auditEvents.target}->>'personId' = ${victimUser.id}`).orderBy(auditEvents.createdAt))
      .map((event) => [event.eventType, event.userId, event.decision, event.carriedOut, event.botId, event.target]);
    expect(trail).toEqual([
      ["session.signed_in", victimUser.id, "allow", true, null, { personId: victimUser.id }],
      ["person.invitation_accepted", victimUser.id, "allow", true, null, expect.objectContaining({ personId: victimUser.id, role: "member" })],
      ["person.access_revoked", adminUser.id, "allow", true, null, { personId: victimUser.id }],
      ["session.refused", victimUser.id, "deny", false, null, { personId: victimUser.id, reason: "revoked" }],
    ]);
    expect(JSON.stringify(trail)).not.toContain(victim.email);
  });
});
