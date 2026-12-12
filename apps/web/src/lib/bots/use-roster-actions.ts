import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { archiveBot, updateBotRoster, type Bot } from "../../api/bots";
import { ApiError } from "../../api/client";
import { pinPlan, reorderPlan, rollbackRoster, type RosterPlan } from "./roster";

export function useRosterActions(onArchived: (id: string) => void) {
  const client = useQueryClient();
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function work(action: () => Promise<void>) {
    if (locked.current) return false;
    locked.current = true; setBusy(true); setError(null);
    await client.cancelQueries({ queryKey: queryKeys.bots });
    try { await action(); return true; }
    catch (cause) {
      const body = cause instanceof ApiError ? cause.body : null;
      setError(body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : "Could not update the bot roster. Try again.");
      return false;
    } finally { await client.invalidateQueries({ queryKey: queryKeys.bots }); locked.current = false; setBusy(false); }
  }
  const change = (plan: (bots: Bot[]) => RosterPlan<Bot>) => work(async () => {
    const before = client.getQueryData<Bot[]>(queryKeys.bots) ?? [];
    const next = plan(before);
    client.setQueryData(queryKeys.bots, next.bots);
    const saved: string[] = [];
    try {
      for (const { id, ...patch } of next.patches) { await updateBotRoster(id, patch); saved.push(id); }
    } catch (cause) {
      client.setQueryData<Bot[]>(queryKeys.bots, (current) => rollbackRoster(current ?? [], before, next.bots));
      // A reorder may have saved some positions before failing. Best effort restores those too;
      // the following invalidation always reconciles the client with the server's actual order.
      await Promise.allSettled(saved.map((id) => {
        const previous = before.find((bot) => bot.id === id)!;
        return updateBotRoster(id, { pinned: previous.pinned, position: previous.position });
      }));
      throw cause;
    }
  });
  return { busy, error, pin: (id: string) => change((bots) => pinPlan(bots, id)), reorder: (id: string, target: string) => change((bots) => reorderPlan(bots, id, target)), archive: (id: string) => work(async () => {
    await archiveBot(id);
    client.setQueryData<Bot[]>(queryKeys.bots, (bots) => bots?.filter((bot) => bot.id !== id));
    onArchived(id);
  }) };
}
