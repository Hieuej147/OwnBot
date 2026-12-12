import { domainToASCII } from "node:url";

/**
 * Which addresses may sign in (OpenBot server/src/auth/email-domain.ts): SIGNIN_ALLOWED_EMAIL_DOMAINS,
 * exact (no wildcards: example.com admits neither sub.example.com nor evil-example.com), compared in
 * one IDNA spelling for both sides. An empty list admits everybody.
 */

/** One domain in the spelling both sides are reduced to: lower case, IDNA (punycode), no leading @ or trailing dot. */
export function normalizeDomain(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^@+/, "").replace(/\.+$/, "");
  if (!trimmed) return undefined;
  const ascii = domainToASCII(trimmed.toLowerCase());
  return ascii.length > 0 ? ascii.toLowerCase() : undefined;
}

/**
 * The domain after the last @; an unquoted local part with another @ is not an address
 * (attacker@evil.test@example.com is refused, not read as being at example.com).
 */
function emailDomain(email: string): string | undefined {
  const at = email.lastIndexOf("@");
  if (at <= 0) return undefined;
  const local = email.slice(0, at);
  if (local.includes("@") && !(local.startsWith('"') && local.endsWith('"'))) return undefined;
  return normalizeDomain(email.slice(at + 1));
}

/** May this address sign in? Once a list exists, an address with no readable domain may not. */
export function emailDomainAllowed(email: string | null | undefined, allowedDomains: readonly string[]): boolean {
  if (allowedDomains.length === 0) return true;
  if (typeof email !== "string") return false;
  const domain = emailDomain(email);
  if (!domain) return false;
  return allowedDomains.some((allowed) => normalizeDomain(allowed) === domain);
}
