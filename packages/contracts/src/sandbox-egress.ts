import { z } from "zod";
import { EgressHostListSchema, type EgressPolicy, egressHostProblem } from "./sandbox.ts";

/**
 * A bot's sandbox network allowlist: the exact hosts
 * its computer may reach through its own egress proxy. The owner's list, cut down to the operator's
 * ceiling (SANDBOX_EGRESS_ALLOWED_HOSTS), is what the proxy enforces; nothing is ever added by
 * default. The host rules and the policy the supervisor renders live in sandbox.ts (the one
 * contract file the sandbox deployables load); the proxy checks them again
 * (apps/egress-proxy/wrapper/policy.go).
 */

/** PUT /api/bots/:botId/sandbox/egress. strict(): the revision and the effective list are the server's. */
export const SandboxEgressBodySchema = z.object({ enabled: z.boolean(), hosts: EgressHostListSchema }).strict();
export type SandboxEgressBody = z.infer<typeof SandboxEgressBodySchema>;
export const WebAccessBodySchema = z.object({ webAccess: z.boolean() }).strict();
export type WebAccessBody = z.infer<typeof WebAccessBodySchema>;

/** GET and PUT /api/bots/:botId/sandbox/egress. */
export const SandboxEgressSchema = z
  .object({
    /** Whether this server runs a sandbox at all (SANDBOX_PROVIDER is not none). */
    available: z.boolean(),
    webAccess: z.boolean(),
    maySetWebAccess: z.boolean().optional(),
    enabled: z.boolean(),
    hosts: z.array(z.string()),
    revision: z.number().int().min(1),
    /** What the proxy allows: the owner's hosts the operator also allows, none while disabled. */
    effectiveHosts: z.array(z.string()),
    /** The owner's hosts the operator does not allow. */
    blockedByOperator: z.array(z.string()),
    updatedAt: z.string().nullable(),
  })
  .strict();
export type SandboxEgress = z.infer<typeof SandboxEgressSchema>;

/** The owner's hosts split by the operator's ceiling, in the owner's order. */
export function splitByCeiling(hosts: readonly string[], ceiling: ReadonlySet<string>): { allowed: string[]; blocked: string[] } {
  return { allowed: hosts.filter((host) => ceiling.has(host)), blocked: hosts.filter((host) => !ceiling.has(host)) };
}

/** What the proxy enforces for a bot: nothing while disabled, else owner ∩ operator. */
export function effectiveEgressPolicy(row: { enabled: boolean; hosts: readonly string[]; revision: number }, ceiling: ReadonlySet<string>): EgressPolicy {
  return { revision: row.revision, hosts: row.enabled ? splitByCeiling(row.hosts, ceiling).allowed : [] };
}

/** SANDBOX_EGRESS_ALLOWED_HOSTS: hosts separated by commas or white space; any invalid one is an error. */
export function parseEgressCeiling(raw: string | undefined): ReadonlySet<string> {
  const hosts = (raw ?? "").split(/[\s,]+/).filter((host) => host !== "");
  for (const host of hosts) {
    if (egressHostProblem(host)) throw new Error(`SANDBOX_EGRESS_ALLOWED_HOSTS has an invalid host (${egressHostProblem(host)}); use exact lower-case ASCII host names`);
  }
  return new Set(hosts);
}

/** The policy of a bot without a saved row: disabled, nothing allowed. */
export const DEFAULT_EGRESS = { enabled: false, hosts: [] as string[], revision: 1 } as const;

export const SandboxEgressResponseSchema = z.object({ egress: SandboxEgressSchema });

export const MemberWebAccessSettingSchema = z.object({ allowed: z.boolean() }).strict();
export const MEMBER_WEB_VISITS_LIMIT = 100;
export const MemberWebVisitSchema = z.object({
  host: z.string().max(253).refine((host) => !egressHostProblem(host) || z.string().ip({ version: "v4" }).safeParse(host).success),
  at: z.string().datetime(),
}).strict();
export type MemberWebVisit = z.infer<typeof MemberWebVisitSchema>;
export const MemberWebVisitsSchema = z.object({ visits: z.array(MemberWebVisitSchema).max(MEMBER_WEB_VISITS_LIMIT) }).strict();
