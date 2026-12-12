import { createHmac, timingSafeEqual } from "node:crypto";
import { SANDBOX_AUTHORITY_MAX_TTL_MS, type SandboxAuthority, authorityPayload } from "../../../packages/contracts/src/sandbox.ts";

/** How many operation ids are remembered to refuse a replay (oldest forgotten first). */
const SEEN_OPERATIONS_MAX = 4096;

/** Constant-time comparison of two secrets of any length. */
export function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The computer's check of each operation's authority: signed with this
 * generation's token, for this bot and generation, not expired, not valid longer than
 * SANDBOX_AUTHORITY_MAX_TTL_MS, a fence never lower than the highest seen (a worker that lost its
 * lease cannot act after the new one did), and an operation id never seen before. The server
 * can use an already-seen id only to return the status of a previously accepted job.
 */
export function createAuthorityCheck(options: { token: string; botId: string; generation: number; now?: () => number }) {
  const now = options.now ?? Date.now;
  let highestFence = -1;
  const seen = new Set<string>();
  return (authority: SandboxAuthority, signature: string, existingJob = false): boolean => {
    const expected = createHmac("sha256", options.token).update(authorityPayload(authority)).digest("hex");
    if (!sameSecret(signature, expected)) return false;
    if (authority.botId !== options.botId || authority.generation !== options.generation) return false;
    const at = now();
    if (authority.expiresAt <= at || authority.issuedAt > at + 5_000) return false;
    if (authority.expiresAt - authority.issuedAt > SANDBOX_AUTHORITY_MAX_TTL_MS) return false;
    if (authority.fence < highestFence) return false;
    if (seen.has(authority.operationId)) return existingJob;
    highestFence = authority.fence;
    seen.add(authority.operationId);
    if (seen.size > SEEN_OPERATIONS_MAX) seen.delete(seen.values().next().value!);
    return true;
  };
}
