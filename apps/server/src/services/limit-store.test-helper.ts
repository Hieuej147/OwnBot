import { randomUUID } from "node:crypto";
import type { LimitStore } from "./limit-store.ts";

export function testLimitStore(): LimitStore {
  const budgets = new Map<string, { count: number; expiresAt: number }>();
  const leases = new Map<string, string>();
  return {
    async consume(userId, policy, max, windowMs) {
      const key = JSON.stringify([userId, policy]);
      const now = Date.now();
      const budget = budgets.get(key);
      if (!budget || budget.expiresAt <= now) {
        budgets.set(key, { count: 1, expiresAt: now + windowMs });
        return true;
      }
      if (budget.count >= max) return false;
      budget.count++;
      return true;
    },
    async reserve(userId, pool, max) {
      const key = JSON.stringify([userId, pool]);
      const active = Array.from(leases.values()).filter((value) => value === key).length;
      if (active >= max) return;
      const id = randomUUID();
      leases.set(id, key);
      return id;
    },
    async renew(id) { return leases.has(id); },
    async release(id) { leases.delete(id); },
  };
}
