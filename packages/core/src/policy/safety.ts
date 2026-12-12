import type { PolicyContext, SafetyCategory } from "@ownbot/contracts";

/*
 * Built-in safety requirements, adapted from OpenBot server/src/approvals/policy.ts (MIT,
 * © CopilotKit): changing a credential, changing security or sharing settings, and paying always go
 * to the person, before and regardless of any rule, preference or reviewer verdict.
 *
 * Deliberately broad: a false hand-off costs one click, a missed one costs an account or money.
 * OwnBot deviation: they apply only to actions that reach outside OwnBot (a host, an MCP server, a
 * Composio toolkit). A message between bots or a file in the bot's own workspace that mentions a
 * password is not a password change.
 */
const REQUIREMENTS: readonly { category: Exclude<SafetyCategory, "none">; reason: string; pattern: RegExp }[] = [
  {
    category: "credentials",
    reason: "Changing a password, passcode, two-factor setting, recovery code or other credential is always done by the person.",
    pattern:
      /pass(word|code|phrase)|passwd|\b2fa\b|two[-_ ]?factor|\bmfa\b|one[-_ ]?time[-_ ]?code|\botp\b|recovery[-_ ]?(code|key|email|phone)|security[-_ ]?question|api[-_ ]?key|access[-_ ]?token|credential|sign[-_ ]?in[-_ ]?method/i,
  },
  {
    category: "security_settings",
    reason: "Changing security, sharing or access settings on an account is always done by the person.",
    pattern:
      /security[-_ ]?settings?|\/settings\/security|account[-_ ]?security|sharing[-_ ]?settings?|share[-_ ]?with[-_ ]?(anyone|public)|make[-_ ]?public|admin[-_ ]?role|grant[-_ ]?admin|permission[-_ ]?settings?|delete[-_ ]?(my[-_ ]?)?account|close[-_ ]?account/i,
  },
  {
    category: "payments",
    reason: "Paying, purchasing or moving money is always done by the person.",
    pattern:
      /payment|\bpay(ing)?\b|pay[-_ ]?now|checkout|purchase|place[-_ ]?order|buy[-_ ]?now|\bwire\b|bank[-_ ]?transfer|transfer[-_ ]?(money|funds)|send[-_ ]?money|credit[-_ ]?card|card[-_ ]?number|\bcvv\b|\biban\b|routing[-_ ]?number|billing/i,
  },
];

/** What the reviewer's safety category means, in words. */
export const SAFETY_REASONS: Readonly<Record<Exclude<SafetyCategory, "none">, string>> = {
  credentials: "The reviewer found this changes a password, passcode, two-factor setting or other credential, which is always done by the person.",
  security_settings: "The reviewer found this changes security, sharing or access settings, which is always done by the person.",
  payments: "The reviewer found this pays, purchases or moves money, which is always done by the person.",
};

/** Words of a value: strings, numbers and keys, to a fixed depth. */
export function flattenWords(value: unknown, depth = 0): string {
  if (depth > 6 || value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((entry) => flattenWords(entry, depth + 1)).join(" ");
  if (typeof value === "object") return Object.entries(value).map(([key, entry]) => `${key} ${flattenWords(entry, depth + 1)}`).join(" ");
  return "";
}

/** The action reaches an account outside OwnBot. */
export function reachesOutside(context: PolicyContext): boolean {
  return Boolean(context.host || context.server || context.composioToolkit);
}

/** The requirement an action falls under, or null. Reads never do: reading a checkout page is not paying. */
export function safetyRequirement(context: PolicyContext, args: unknown): { category: Exclude<SafetyCategory, "none">; reason: string } | null {
  if (context.intent === "read" || !reachesOutside(context)) return null;
  const words = [context.tool, context.host ?? "", context.server ?? "", context.composioToolkit ?? "", flattenWords(args)].join(" ");
  const hit = REQUIREMENTS.find((entry) => entry.pattern.test(words));
  return hit ? { category: hit.category, reason: hit.reason } : null;
}
