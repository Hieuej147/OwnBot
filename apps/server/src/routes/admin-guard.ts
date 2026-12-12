import { isHostManager } from "@ownbot/contracts";
import type { Context } from "hono";
import { AuthRequestError } from "../auth/errors.ts";

/** The signed-in administrator's id; anybody else is 403 before anything is read. */
export function requireAdmin(c: Context): string {
  const actor = c.get("actor");
  if (!isHostManager(actor.role)) throw new AuthRequestError("forbidden");
  return actor.id;
}
