import type { BotOverview } from "@ownbot/contracts";

type ApprovalDeadline = Pick<BotOverview, "pendingApprovalsExpireAt">;
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Keep one wake-up for the next approval deadline in the cached roster. */
export function createBotApprovalRefresh(refresh: () => void) {
  let bots: readonly ApprovalDeadline[] | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    const now = Date.now();
    let earliest = Infinity;
    for (const bot of bots ?? []) {
      const expiry = Date.parse(bot.pendingApprovalsExpireAt ?? "");
      if (expiry > now) earliest = Math.min(earliest, expiry);
    }
    if (!Number.isFinite(earliest)) return;
    function wake() {
      const remaining = earliest - Date.now();
      if (remaining > 0) {
        timer = setTimeout(wake, Math.min(remaining, MAX_TIMEOUT_MS));
        return;
      }
      schedule();
      refresh();
    }
    timer = setTimeout(wake, Math.min(earliest - now, MAX_TIMEOUT_MS));
  }

  return {
    update(next: readonly ApprovalDeadline[] | undefined) {
      if (next === bots) return;
      bots = next;
      clearTimeout(timer);
      schedule();
    },
    dispose() {
      clearTimeout(timer);
    },
  };
}
