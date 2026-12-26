import { parseBody } from "../routes/bots.ts";
import { Hono, type MiddlewareHandler } from "hono";
import { type AuthConfigResponse, type UserRole, MeResponseSchema, AccountTimezoneSchema, AdoptAccountTimezoneSchema, HostInviteCodeSchema } from "@ownbot/contracts";
import { DEV_USER_EMAIL, DEV_USER_ID, type Db, accountTimezone, adoptAccountTimezone, setAccountTimezone, storedAccountTimezone, acceptHostInvitation, findDeviceUser, recordDeviceUse, getHostOwnerId, getSignInIdentity, getUserRole, isCurrentBrowserSession, isEmailRevoked, isLocalOwnerEnabled } from "@ownbot/db";
import { addressTrusted, type Auth, createAuth } from "./better-auth.ts";
import { RequestError } from "../http/errors.ts";
import { withClientIp } from "../http/client-ip.ts";
import { limitRequestBody, MAX_AUTH_REQUEST_BYTES, MAX_INVITATION_REQUEST_BYTES, requestBodyLimit } from "../http/request-body-limit.ts";
import type { CheckRequestBudget } from "../http/request-limits.ts";
import { AuthRequestError } from "./errors.ts";
import { reachOf, type AuthSettings } from "./settings.ts";

/** Who the request is, set by requireUser for every route behind it. */
export interface Actor {
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
}

declare module "hono" {
  interface ContextVariableMap {
    actorId: string;
    actor: Actor;
    credential: "single_user" | "browser" | "device";
    hostMember: boolean;
    authCredentialId: string | undefined;
    browserSessionId: string | undefined;
    deviceId: string | undefined;
    checkCredential: () => Promise<boolean>;
  }
}

/** The app's way of knowing who a request is: the one dev user, or better-auth sessions. */
export type AppAuth =
  | { mode: "single_user"; trustedOrigins: readonly string[] }
  | { mode: "providers"; trustedOrigins: readonly string[]; settings: Extract<AuthSettings, { mode: "providers" }>; auth: Auth };

export function createAppAuth(db: Db, settings: AuthSettings): AppAuth {
  if (settings.mode === "single_user") return { mode: "single_user", trustedOrigins: settings.trustedOrigins };
  return { mode: "providers", trustedOrigins: settings.trustedOrigins, settings, auth: createAuth(settings, db) };
}

/** The single-user actor (OpenBot DEV_ACTOR): the fixed host owner. */
const SINGLE_USER: Actor = { id: DEV_USER_ID, email: DEV_USER_EMAIL, name: null, role: "owner" };

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const DEVICE_ONLY_PATHS = new Set(["/api/me/devices/current", "/api/me/devices/current/push-token", "/api/me/devices/web-session"]);
const DEVICE_PUSH_REGISTRATION_PATH = /^\/api\/me\/devices\/current\/push-token\/[^/]+\/(settings|delivery)\/?$/;

export function requestOrigin(headers: Headers): string | undefined {
  const origin = headers.get("origin");
  if (origin && origin !== "null") return origin;
  const referer = headers.get("referer");
  if (!referer) return undefined;
  try {
    return new URL(referer).origin;
  } catch {
    return undefined;
  }
}

/** State changes from a browser, including single-user mode, require a trusted origin. */
export function trustedOriginOnly(auth: AppAuth): MiddlewareHandler {
  const trusted = new Set(auth.trustedOrigins);
  return async (c, next) => {
    if (STATE_CHANGING.has(c.req.method) && c.get("credential") !== "device") {
      if (DEVICE_ONLY_PATHS.has(c.req.path) || DEVICE_PUSH_REGISTRATION_PATH.test(c.req.path)) throw new RequestError("not_found");
      const origin = requestOrigin(c.req.raw.headers);
      if (!origin || !trusted.has(origin)) throw new AuthRequestError("origin_refused");
    }
    await next();
  };
}

const DEVICE_AUTH = /^Bearer (obd_[A-Za-z0-9_-]{43})$/i;

export function deviceKeysEnabled(auth: AppAuth, publicUrl?: string): boolean {
  if (auth.mode !== "providers") return false;
  const origin = publicUrl ?? auth.settings.baseUrl;
  return origin.startsWith("https://") || reachOf(origin) === "loopback";
}

export async function findAuthorizedDevice(db: Db, authorization: string | undefined) {
  const key = DEVICE_AUTH.exec(authorization ?? "")?.[1];
  const device = key ? await findDeviceUser(db, key) : undefined;
  if (!device || await isEmailRevoked(db, device.email)) return;
  return device;
}

/** Resolves the live role on every request for cookie sessions and per-device credentials. */
export function requireUser(auth: AppAuth, db: Db, checkBudget: CheckRequestBudget, publicUrl?: string): MiddlewareHandler {
  const allowsDeviceKeys = deviceKeysEnabled(auth, publicUrl);
  return async (c, next) => {
    let actor = SINGLE_USER;
    let credential: "single_user" | "browser" | "device" = "single_user";
    let checkCredential = () => isLocalOwnerEnabled(db);
    if (auth.mode === "providers") {
      const authorization = c.req.header("Authorization");
      credential = authorization === undefined ? "browser" : "device";
      const key = DEVICE_AUTH.exec(authorization ?? "")?.[1];
      const browser = credential === "browser"
        ? await auth.auth.api.getSession({ headers: c.req.raw.headers, query: { disableCookieCache: true } })
        : null;
      const device = allowsDeviceKeys ? await findAuthorizedDevice(db, authorization) : undefined;
      const user = credential === "device" ? device : browser?.user;
      c.set("authCredentialId", browser ? `browser:${browser.session.id}` : device ? `device:${device.deviceId}` : undefined);
      c.set("browserSessionId", allowsDeviceKeys ? browser?.session.id : undefined);
      if (!user || (browser && !await isCurrentBrowserSession(db, user.id, browser.session.id))) {
        checkBudget(c);
        throw new AuthRequestError("unauthorized");
      }
      const role = await getUserRole(db, user.id);
      if (!role) {
        checkBudget(c, user.id);
        throw new AuthRequestError("forbidden");
      }
      actor = { id: user.id, email: user.email, name: user.name || null, role };
      if (device) {
        await recordDeviceUse(db, user.id, device.deviceId, device.lastUsedAt);
        c.set("deviceId", device.deviceId);
      }
      // Recheck this credential without sliding the browser session or issuing cookies.
      const stillValid = browser
        ? () => isCurrentBrowserSession(db, user.id, browser.session.id)
        : async () => {
            const current = key ? await findDeviceUser(db, key) : undefined;
            return current?.id === user.id && !await isEmailRevoked(db, current.email);
          };
      checkCredential = async () => await stillValid() && Boolean(await getUserRole(db, user.id));
    } else if (!await checkCredential()) {
      checkBudget(c);
      throw new AuthRequestError("unauthorized");
    }
    c.set("actor", actor);
    c.set("actorId", actor.id);
    c.set("credential", credential);
    c.set("checkCredential", checkCredential);
    c.set("hostMember", actor.role === "member" && Boolean(await getHostOwnerId(db)));
    await next();
  };
}

/**
 * better-auth refuses (415) a POST whose body stream is present but not JSON. Behind the edge proxy a
 * bodiless POST such as sign-out arrives as `content-length: 0` with an empty stream, so it is read as `{}`.
 */
function emptyAuthBodyAsJson(request: Request): Request {
  if (request.method !== "POST" || request.headers.get("content-length") !== "0" || request.headers.has("transfer-encoding")) return request;
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Request(request, { headers, body: "{}" });
}

/** Before requireUser: better-auth's own routes (/api/auth/*) and how this deployment signs in. */
export function publicAuthRoutes(auth: AppAuth, db: Db, checkBudget: CheckRequestBudget): Hono {
  const app = new Hono();
  app.get("/auth-config", (c) => {
    const desktop = { webSession: true, computers: true };
    if (auth.mode === "single_user") return c.json({ mode: "single_user", desktop } satisfies AuthConfigResponse);
    const { settings } = auth;
    const providers: Extract<AuthConfigResponse, { mode: "providers" }>["providers"] = [
      ...(settings.google ? [{ id: "google" as const, name: "Google" }] : []),
      ...(settings.microsoft ? [{ id: "microsoft" as const, name: "Microsoft" }] : []),
      ...(settings.okta ? [{ id: "okta" as const, name: "Okta" }] : []),
      ...(settings.oidc ? [{ id: "oidc" as const, name: settings.oidc.name }] : []),
    ];
    return c.json({ mode: "providers", providers, desktop } satisfies AuthConfigResponse);
  });
  if (auth.mode === "providers") {
    app.on(["GET", "POST"], "/auth/*", trustedOriginOnly(auth), requestBodyLimit(MAX_AUTH_REQUEST_BYTES),
      (c) => auth.auth.handler(emptyAuthBodyAsJson(withClientIp(c.req.raw, c.get("clientIp")))));
    app.post("/invitations/accept", trustedOriginOnly(auth), async (c) => {
      const session = await auth.auth.api.getSession({ headers: c.req.raw.headers, query: { disableCookieCache: true } });
      if (!session || !await isCurrentBrowserSession(db, session.user.id, session.session.id)) {
        checkBudget(c);
        throw new AuthRequestError("unauthorized");
      }
      checkBudget(c, session.user.id);
      const identity = await getSignInIdentity(db, session.user.id);
      if (!identity || !addressTrusted(auth.settings, identity)) throw new AuthRequestError("forbidden");
      c.req.raw = await limitRequestBody(c.req.raw, MAX_INVITATION_REQUEST_BYTES);
      const { code } = await parseBody(c, HostInviteCodeSchema);
      if (!await acceptHostInvitation(db, { userId: session.user.id, sessionId: session.session.id, email: identity.email, code })) {
        throw new RequestError("not_found");
      }
      return c.body(null, 204);
    });
  }
  return app;
}

/** Behind requireUser: who the request is. */
export function actorRoutes(db: Db): Hono {
  const app = new Hono();
  app.get("/me/timezone", async (c) => c.json({ timezone: await accountTimezone(db, c.get("actorId")) }));
  app.post("/me/timezone/adopt", async (c) => {
    const { timezone } = await parseBody(c, AdoptAccountTimezoneSchema);
    return c.json({ timezone: await adoptAccountTimezone(db, c.get("actorId"), timezone) });
  });
  app.put("/me/timezone", async (c) => {
    const body = await parseBody(c, AccountTimezoneSchema);
    await setAccountTimezone(db, c.get("actorId"), body.timezone);
    return c.json(body);
  });
  app.get("/me", async (c) => {
    const user = c.get("actor");
    return c.json(MeResponseSchema.parse({ user, timezone: await storedAccountTimezone(db, user.id) }));
  });
  return app;
}
