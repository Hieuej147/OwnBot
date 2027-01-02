import { z } from "zod";
import { AUTH_AUDIT_EVENT_TYPES } from "./audit-events.ts";
import { OwnerProviderUsageSchema, ProviderIdSchema, SharedProviderUsageSchema } from "./providers.ts";

export const USER_ROLES = ["owner", "admin", "member"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const INVITABLE_ROLES = ["admin", "member"] as const;
export const HOST_INVITATION_REQUIRED = "invitation_required";

export function isHostManager(role: UserRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

export function mayManageHostRole(actor: UserRole, target: UserRole): boolean {
  return isHostManager(actor) && target !== "owner";
}

/** The identity providers a deployment can sign people in with, in the order the sign-in page shows them. */
export const AUTH_PROVIDER_IDS = ["google", "microsoft", "okta", "oidc"] as const;
export type AuthProviderId = (typeof AUTH_PROVIDER_IDS)[number];

/**
 * GET /api/auth-config (public): how this deployment signs people in. "single_user": no sign-in,
 * every request is the one dev user (OWNBOT_SINGLE_USER); "providers": sign in with one of these.
 */
const DesktopCapabilitySchema = z.object({ webSession: z.boolean(), computers: z.boolean() }).strict();

export const AuthConfigResponseSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("single_user"), desktop: DesktopCapabilitySchema.optional() }).strict(),
  z.object({ mode: z.literal("providers"), desktop: DesktopCapabilitySchema.optional(), providers: z.array(z.object({ id: z.enum(AUTH_PROVIDER_IDS), name: z.string() }).strict()) }).strict(),
]);
export type AuthConfigResponse = z.infer<typeof AuthConfigResponseSchema>;

/** GET /api/me: who the request is and whether they have a saved time zone. */
export const MeResponseSchema = z
  .object({
    user: z.object({ id: z.string().uuid(), email: z.string(), name: z.string().nullable(), role: z.enum(USER_ROLES) }).strict(),
    timezone: z.string().nullable().optional(),
  })
  .strict();
export type MeResponse = z.infer<typeof MeResponseSchema>;

/** GET /api/admin/people (administrators): everybody in the deployment. */
export const PersonSchema = z
  .object({
    id: z.string().uuid(),
    email: z.string(),
    name: z.string().nullable(),
    /** null: nobody gave them a role (they cannot use the app). */
    role: z.enum(USER_ROLES).nullable(),
    /** Compatibility flag for the protected owner record. */
    configuredAdmin: z.boolean(),
    revoked: z.boolean(),
    ownerProviders: z.array(OwnerProviderUsageSchema).optional(),
    sharedProviders: z.array(SharedProviderUsageSchema).optional(),
    lastSignedInAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .strict();
export type Person = z.infer<typeof PersonSchema>;
export const PeopleResponseSchema = z.object({ people: z.array(PersonSchema) }).strict();
export type PeopleResponse = z.infer<typeof PeopleResponseSchema>;

/** PUT /api/admin/people/:id/role */
export const PersonRoleBodySchema = z.object({ role: z.enum(INVITABLE_ROLES) }).strict();

/** GET /api/admin/sign-in-activity (administrators): the sign-in audit trail, newest first. */
export const AuthEventSchema = z
  .object({
    id: z.string().uuid(),
    type: z.enum(AUTH_AUDIT_EVENT_TYPES),
    at: z.string(),
    actor: z.object({ id: z.string(), email: z.string().nullable() }).strict(),
    person: z.object({ id: z.string(), email: z.string().nullable() }).strict().nullable(),
    role: z.string().nullable(),
    reason: z.string().nullable(),
  })
  .strict();
export type AuthEvent = z.infer<typeof AuthEventSchema>;
export const AuthEventsResponseSchema = z.object({ events: z.array(AuthEventSchema) }).strict();
export type AuthEventsResponse = z.infer<typeof AuthEventsResponseSchema>;

/** better-auth 1.7.14 social sign-in and sign-out responses used by the web transport. */
export const SignInResponseSchema = z.object({ url: z.string(), redirect: z.boolean().optional() });
export const SignOutResponseSchema = z.object({ success: z.boolean(), url: z.string().optional() });

export const CLI_SHARING_TERMS = "Shared CLI runs use Team API keys through the host’s model gateway. I accept the provider terms for shared use.";

export const HostInviteBodySchema = z.object({ email: z.string().trim().email().max(254), role: z.enum(INVITABLE_ROLES) }).strict();
export const HostInviteCodeSchema = z.object({ code: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
export const HostInviteSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  role: z.enum(INVITABLE_ROLES),
  expiresAt: z.string().datetime(),
});
export const HostInvitesResponseSchema = z.object({ invitations: z.array(HostInviteSchema) });
export const HostInviteCreatedSchema = HostInviteSchema.merge(HostInviteCodeSchema);
export const HostAccessBodySchema = z.object({ acknowledgeProviderTerms: z.boolean().optional() }).strict();
export const BotAccessLevelSchema = z.enum(["none", "chat", "manage"]);
export type BotAccessLevel = z.infer<typeof BotAccessLevelSchema>;
export const HostBotAccessBodySchema = HostAccessBodySchema.extend({ level: BotAccessLevelSchema.default("chat") });
export const HostAccessResponseSchema = z.object({
  bots: z.array(z.string().uuid()),
  botLevels: z.array(z.object({ botId: z.string().uuid(), level: BotAccessLevelSchema.exclude(["none"]) })).default([]),
  mcpServers: z.array(z.string().uuid()),
});
export type HostAccessResponse = z.infer<typeof HostAccessResponseSchema>;
export const HostMemberProvidersSchema = z.object({ providers: z.array(ProviderIdSchema) });
/** A committed revoke whose local cleanup needs a retry (503). The member is already denied. */
export const OffboardingCleanupPendingSchema = z.object({ error: z.literal("offboarding_cleanup_pending") }).strict();

/** POST /api/me/devices uses an active browser session and trusted Origin. */
export const HostDeviceBodySchema = z.object({ name: z.string().trim().min(1).max(80) }).strict();
export const HostSessionSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  kind: z.enum(["browser", "device"]),
  name: z.string().nullable(),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  lastUsedAt: z.string().datetime().nullable().optional(),
});
export type HostSession = z.infer<typeof HostSessionSchema>;
export const HostSessionsResponseSchema = z.object({ sessions: z.array(HostSessionSchema) });
export const HostDeviceCreatedSchema = HostSessionSchema.extend({ key: z.string().regex(/^obd_[A-Za-z0-9_-]{43}$/) });

export const MOBILE_SIGN_IN_PAGE = "/mobile-sign-in";
export const MOBILE_SIGN_IN_RETURN = "ownbot://mobile-sign-in";
export const MobileSignInStartSchema = HostDeviceBodySchema.extend({
  name: HostDeviceBodySchema.shape.name.refine((name) => !/[\u0000-\u001f\u007f]/.test(name)),
});
export const MobileSignInFlowSchema = z.object({ flowId: z.string().uuid() }).strict();
const mobileSignInVerifier = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const MobileSignInPendingSchema = MobileSignInFlowSchema.extend({ verifier: mobileSignInVerifier });
export const MobileSignInDecisionSchema = MobileSignInFlowSchema.extend({ decision: z.enum(["allow", "cancel"]) });
const mobileSignInCode = z.string().regex(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/)
  .refine((code) => MobileSignInFlowSchema.shape.flowId.safeParse(code.slice(0, 36)).success);
export const MobileSignInReturnSchema = z.object({ code: mobileSignInCode }).strict();
export const MobileSignInExchangeSchema = MobileSignInReturnSchema.extend({ verifier: mobileSignInVerifier });

/** POST /api/me/devices/web-session (no body) and GET /api/desktop-session?code=… */
export const DesktopSessionCodeSchema = z.object({ code: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
