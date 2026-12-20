import type { AgentStdioSession, SandboxContext } from "@ownbot/adapter-kit";

const RENEW_RETRY_MS = 5_000;

/**
 * Keeps one CLI session's authority alive while its worker still holds the run and the computer.
 * The session stops when the lease is lost, the computer refuses, or the authority expires.
 */
export function createAgentRenewal({ context, ttlMs, now, renewLease, stop, onUnsupported }: {
  /** Its authority is replaced only after the computer acknowledged the new one. */
  context: SandboxContext;
  ttlMs: number;
  now: () => Date;
  /** Extends the computer lease and returns when it did, or undefined when the claim is lost. */
  renewLease: () => Promise<number | undefined>;
  stop: () => void;
  onUnsupported: () => void;
}) {
  let renewalTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  const clear = () => { clearTimeout(renewalTimer); clearTimeout(expiryTimer); };
  const remaining = () => context.authority.expiresAt - now().getTime();
  const ended = () => context.signal.aborted || remaining() <= 0;

  return {
    keepAlive(stdio: Pick<AgentStdioSession, "renewAuthority" | "stop">): void {
      if (started || context.signal.aborted) return;
      started = true;
      const renewAuthority = stdio.renewAuthority?.bind(stdio);
      if (!renewAuthority) { onUnsupported(); return; }
      const stopSession = () => { stop(); stdio.stop(); };
      const schedule = () => {
        clearTimeout(expiryTimer);
        expiryTimer = setTimeout(stopSession, Math.max(0, remaining()));
        renewalTimer = setTimeout(() => { void renew(); }, Math.max(0, remaining() - ttlMs / 2));
      };
      const renew = async () => {
        if (ended()) return;
        try {
          const issuedAt = await renewLease();
          if (ended()) return;
          if (issuedAt === undefined) { stopSession(); return; }
          const authority = { ...context.authority, issuedAt, expiresAt: issuedAt + ttlMs, operationId: crypto.randomUUID() };
          const accepted = await renewAuthority(authority);
          if (ended()) return;
          if (!accepted) { stopSession(); return; }
          context.authority = authority;
          schedule();
        } catch {
          if (ended()) return;
          renewalTimer = setTimeout(() => { void renew(); }, Math.min(RENEW_RETRY_MS, Math.max(1, ttlMs / 4), remaining()));
        }
      };
      context.signal.addEventListener("abort", clear, { once: true });
      schedule();
    },
    close(): void {
      clear();
      context.signal.removeEventListener("abort", clear);
    },
  };
}
