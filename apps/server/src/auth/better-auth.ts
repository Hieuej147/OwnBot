import { createHash } from "node:crypto";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { betterAuth } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { type GenericOAuthConfig, genericOAuth, okta } from "better-auth/plugins";
import { z } from "zod";
import { HOST_INVITATION_REQUIRED } from "@ownbot/contracts";
import { DEV_USER_ID, type Db, accounts, canLinkLocalOwner, claimHostOwner, deleteBrowserSession, getHostOwnerId, getSignInIdentity, getUserEmail, getUserRole, hasInvitation, isCurrentBrowserSession, isEmailRevoked, normalizeEmail, notifyActorRevoked, rateLimits, recordAuthEvent, revokeHostSession, sessions, stampSignIn, users, verifications } from "@ownbot/db";
import { CLIENT_IP_HEADER } from "../http/client-ip.ts";
import { logEvent } from "../logging/context.ts";
import { emailDomainAllowed } from "./email-domain.ts";
import { type AuthSettings, namesNoDirectory } from "./settings.ts";

type ProviderSettings = Extract<AuthSettings, { mode: "providers" }>;

/** Sessions last a week and slide by a day; they are read from the database on every request. */
const SESSION_EXPIRES_S = 7 * 24 * 60 * 60;
const SESSION_UPDATE_AGE_S = 24 * 60 * 60;

const DOMAIN_REFUSED = "This deployment does not admit that email domain. Sign in with your work account, or ask an administrator to add your domain.";
const REVOKED = "Your access to this deployment has been removed.";
const UNVERIFIED = "This deployment needs an email address your identity provider has verified.";

function authRateLimitEnabled(): boolean {
  const override = process.env.AUTH_RATE_LIMIT_ENABLED?.trim().toLowerCase();
  if (!override) return process.env.NODE_ENV === "production";
  if (override === "true" || override === "1") return true;
  if (override === "false" || override === "0") return false;
  throw new Error("AUTH_RATE_LIMIT_ENABLED must be true or false");
}

/** A provider's subject is unique only within its issuer: the account key names both (rakazo packages/auth/src/oidc.ts). */
export function oidcAccountSubject(issuer: string, subject: string): string {
  return createHash("sha256").update(`${issuer}\n${subject}`).digest("hex");
}

/** A verified-id_token OIDC provider: discovery, PKCE, nonce, subject keyed by issuer. */
function verifiedOidc(config: GenericOAuthConfig, issuer: string): GenericOAuthConfig {
  return {
    ...config,
    pkce: true,
    requireIdTokenVerification: true,
    accountSubject: ({ profile }) => (typeof profile.sub === "string" && profile.sub.trim() ? oidcAccountSubject(issuer, profile.sub) : ""),
    mapProfileToUser: (profile) => ({ emailVerified: profile.email_verified === true }),
  };
}

/**
 * Writes a sign-in audit row without ever deciding the sign-in by it (OpenBot index.ts record):
 * these run inside better-auth's hooks, where a throw is a refused sign-in, so a trail that is
 * briefly unavailable is logged instead of locking everybody out.
 */
async function audit(db: Db, event: Parameters<typeof recordAuthEvent>[1]): Promise<void> {
  try {
    await recordAuthEvent(db, event);
  } catch (error) {
    logEvent({ event: "auth.audit_failed", type: event.type, errorName: error instanceof Error ? error.name : typeof error });
  }
}

/**
 * Whether the person's address can be believed: a provider verified it, or they sign in with
 * Microsoft on one named directory, whose administrator writes the addresses (a multi-tenant
 * Microsoft address is written by whichever tenant the person brings, so it is not).
 */
export function addressTrusted(settings: ProviderSettings, identity: { emailVerified: boolean; providers: string[] }): boolean {
  if (identity.emailVerified) return true;
  return settings.microsoft !== undefined && !namesNoDirectory(settings.microsoft.tenantId) && identity.providers.includes("microsoft");
}

/**
 * Who may get a session, decided again at every sign-in (OpenBot server/src/auth/index.ts):
 * the address must be at an allowed domain and not revoked, and, where domains are named, one the
 * address can be believed for. A refusal throws: no session. A person who already exists has the
 * refusal on the audit trail; one who would be new only in the log.
 */
async function admit(db: Db, settings: ProviderSettings, email: string, person?: { id: string; trusted: boolean }): Promise<void> {
  const reason = !emailDomainAllowed(email, settings.allowedEmailDomains)
    ? "email_domain"
    : (await isEmailRevoked(db, email))
      ? "revoked"
      : person && !person.trusted && settings.allowedEmailDomains.length > 0
        ? "email_unverified"
        : undefined;
  if (!reason) return;
  logEvent({ event: "auth.sign_in_refused", reason });
  if (person) await audit(db, { type: "session.refused", userId: person.id, personId: person.id, reason });
  throw new APIError("FORBIDDEN", { code: reason, message: reason === "revoked" ? REVOKED : reason === "email_unverified" ? UNVERIFIED : DOMAIN_REFUSED });
}

/**
 * better-auth on OwnBot's database: identity providers only (no
 * email/password, admission through owner bootstrap or an invitation), sessions in Postgres with
 * no cookie cache, HttpOnly SameSite=Lax cookies (Secure on https), telemetry off.
 */
export function createAuth(settings: ProviderSettings, db: Db) {
  const generic: GenericOAuthConfig[] = [
    ...(settings.okta ? [verifiedOidc(okta({ clientId: settings.okta.clientId, clientSecret: settings.okta.clientSecret, issuer: settings.okta.issuer }), settings.okta.issuer)] : []),
    ...(settings.oidc
      ? [
          verifiedOidc(
            {
              providerId: "oidc",
              name: settings.oidc.name,
              discoveryUrl: `${settings.oidc.issuer}/.well-known/openid-configuration`,
              clientId: settings.oidc.clientId,
              clientSecret: settings.oidc.clientSecret,
              scopes: ["openid", "email", "profile"],
            },
            settings.oidc.issuer,
          ),
        ]
      : []),
  ];
  const callbackProviders = [
    ...(settings.google ? ["google"] : []),
    ...(settings.microsoft ? ["microsoft"] : []),
    ...generic.map(({ providerId }) => providerId),
  ];
  const callbackLimit = { window: 60, max: 30 };
  const sessionLimit = { window: 10, max: 100 };
  const bootstrapEmail = normalizeEmail(settings.initialAdminEmails[0] ?? "");
  // The OAuth callback redirects coded denials to the browser's error return URL.
  const invitationRequired = () => new APIError("FORBIDDEN", { code: HOST_INVITATION_REQUIRED, message: "An invitation to this host is required." });

  return betterAuth({
    appName: "OwnBot",
    baseURL: settings.baseUrl,
    basePath: "/api/auth",
    onAPIError: { errorURL: new URL("/", settings.baseUrl).href },
    secret: settings.secret,
    trustedOrigins: settings.trustedOrigins,
    logger: {
      // Provider payloads may contain unlabelled credentials. Keep the scrubbed diagnostic message.
      log: (level, message) => logEvent({ event: `auth.library_${level}`, message }),
    },
    telemetry: { enabled: false },
    database: drizzleAdapter(db, { provider: "pg", usePlural: true, schema: { users, sessions, accounts, verifications, rateLimits } }),
    rateLimit: {
      enabled: authRateLimitEnabled(),
      storage: "database",
      customRules: {
        // Starting OAuth is cheap for a person and should be rare. Allow extra callbacks for shared IPs.
        "/sign-in/social": { window: 15 * 60, max: 10 },
        ...Object.fromEntries(callbackProviders.map((id) => [`/callback/${id}`, callbackLimit])),
        "/get-session": sessionLimit,
        "/sign-out": sessionLimit,
        // Better Auth checks the budget before routing. Only known paths should create database keys.
        "**": false,
      },
    },
    advanced: {
      database: { generateId: "uuid" },
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      useSecureCookies: settings.baseUrl.startsWith("https://"),
      cookiePrefix: "ownbot",
    },
    user: {
      async validateUserInfo({ user, source }) {
        const email = normalizeEmail(user.email ?? "");
        const trusted = addressTrusted(settings, {
          emailVerified: user.emailVerified === true,
          providers: source.oauth ? [source.oauth.providerId] : [],
        });
        if (source.action === "create-user" && !trusted) return { error: "email_unverified" };
        if (source.action === "link-account") {
          if (user.id !== DEV_USER_ID || email !== bootstrapEmail || !trusted || !await canLinkLocalOwner(db, email)) {
            return { error: "account_linking_refused" };
          }
          await admit(db, settings, email, { id: DEV_USER_ID, trusted });
        }
        if (source.action === "sign-in" && user.id === DEV_USER_ID && (!trusted || email !== await getUserEmail(db, DEV_USER_ID))) {
          return { error: "owner_identity_refused" };
        }
      },
    },
    // Only the verified bootstrap callback above may associate a new provider with the local owner.
    disabledPaths: ["/sign-up/email", "/link-social", "/unlink-account"],
    session: {
      expiresIn: SESSION_EXPIRES_S,
      updateAge: SESSION_UPDATE_AGE_S,
      additionalFields: {
        authEpoch: { type: "number", input: false, returned: false, defaultValue: 0 },
        deviceId: { type: "string", input: false, returned: false, required: false },
      },
    },
    account: {
      encryptOAuthTokens: true,
      accountLinking: {
        enabled: true,
        requireLocalEmailVerified: false,
        trustedProviders: settings.microsoft && !namesNoDirectory(settings.microsoft.tenantId) ? ["microsoft"] : [],
      },
    },
    socialProviders: {
      ...(settings.google ? { google: { clientId: settings.google.clientId, clientSecret: settings.google.clientSecret } } : {}),
      ...(settings.microsoft ? { microsoft: { clientId: settings.microsoft.clientId, clientSecret: settings.microsoft.clientSecret, tenantId: settings.microsoft.tenantId } } : {}),
    },
    plugins: [
      ...(generic.length > 0 ? [genericOAuth({ config: generic })] : []),
      {
        id: "desktop-session",
        endpoints: {
          // Pathless server API. Only the desktop handoff service can supply a consumed binding.
          createDesktopSession: createAuthEndpoint.serverOnly({
            method: "POST",
            body: z.object({ userId: z.string().uuid(), deviceId: z.string().uuid() }),
          }, async (ctx) => {
            const { userId, deviceId } = ctx.body;
            const user = await ctx.context.internalAdapter.findUserById(userId);
            if (!user || !await getUserRole(db, userId)) throw invitationRequired();
            const session = await ctx.context.internalAdapter.createSession(userId, false, { deviceId });
            if (!session) throw invitationRequired();
            await setSessionCookie(ctx, { session, user }, false);
            return ctx.json(null);
          }),
        },
      },
    ],
    databaseHooks: {
      account: {
        create: {
          before: async (account) => {
            if (account.userId === DEV_USER_ID && !await canLinkLocalOwner(db, bootstrapEmail)) {
              throw invitationRequired();
            }
            return { data: account };
          },
          after: async (account) => {
            if (account.userId === DEV_USER_ID) {
              await audit(db, { type: "person.owner_identity_linked", userId: DEV_USER_ID, personId: DEV_USER_ID, role: "owner" });
            }
          },
        },
      },
      user: {
        create: {
          before: async (user) => {
            await admit(db, settings, user.email);
            const ownerId = await getHostOwnerId(db);
            if (ownerId ? !await hasInvitation(db, user.email) : normalizeEmail(user.email) !== bootstrapEmail) {
              throw invitationRequired();
            }
            return { data: user };
          },
        },
      },
      session: {
        delete: {
          after: async (session, context) => {
            if (context?.path !== "/sign-out") return;
            if (typeof session.deviceId === "string" && await revokeHostSession(db, {
              actorId: session.userId, userId: session.userId, id: session.deviceId, kind: "device",
            })) return;
            await notifyActorRevoked(db, session.userId, "feed");
          },
        },
        create: {
          before: async (session) => {
            const identity = await getSignInIdentity(db, session.userId);
            if (!identity) throw invitationRequired();
            const trusted = addressTrusted(settings, identity);
            if (session.userId === DEV_USER_ID && (!trusted || !identity.providers.length)) throw invitationRequired();
            await admit(db, settings, identity.email, { id: session.userId, trusted });
            let ownerId = await getHostOwnerId(db);
            if (!ownerId && trusted && normalizeEmail(identity.email) === bootstrapEmail) {
              await claimHostOwner(db, session.userId);
              ownerId = await getHostOwnerId(db);
            }
            if (!ownerId || (!await getUserRole(db, session.userId) && !(trusted && await hasInvitation(db, identity.email)))) {
              throw invitationRequired();
            }
            return { data: { ...session, authEpoch: identity.authEpoch } };
          },
          after: async (session) => {
            if (!await isCurrentBrowserSession(db, session.userId, session.id)) {
              await deleteBrowserSession(db, session.userId, session.id);
              throw new APIError("FORBIDDEN", { code: "revoked", message: REVOKED });
            }
            await stampSignIn(db, session.userId, session.createdAt);
            await audit(db, { type: "session.signed_in", userId: session.userId, personId: session.userId });
            logEvent({ event: "auth.signed_in", userId: session.userId });
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
