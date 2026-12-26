import { randomUUID } from "node:crypto";
import { consumeMemberRequest, releaseMemberStream, renewMemberStream, reserveMemberStream, type Db } from "@ownbot/db";

export interface LimitStore {
  consume(userId: string, policy: string, max: number, windowMs: number): Promise<boolean>;
  reserve(userId: string, pool: string, max: number, ttlMs: number): Promise<string | undefined>;
  renew(id: string, ttlMs: number): Promise<boolean>;
  release(id: string): Promise<void>;
}

export function createLimitStore(db: Db, backend = process.env.LIMIT_STORE ?? "postgres"): LimitStore {
  if (backend !== "postgres") throw new Error("LIMIT_STORE must be postgres");
  return {
    consume: (userId, policy, max, windowMs) => consumeMemberRequest(db, userId, policy, max, windowMs),
    async reserve(userId, pool, max, ttlMs) {
      const id = randomUUID();
      if (await reserveMemberStream(db, userId, pool, id, max, ttlMs)) return id;
    },
    renew: (id, ttlMs) => renewMemberStream(db, id, ttlMs),
    release: (id) => releaseMemberStream(db, id),
  };
}
