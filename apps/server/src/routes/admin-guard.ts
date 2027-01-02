import { isHostManager } from "@ownbot/contracts";
import type { Context } from "hono";
import { AuthRequestError } from "../auth/errors.ts";

/** Anybody other than a signed-in administrator is refused before anything is read. */
export function requireAdminActor(c: Context) {
  const actor = c.get("actor");
  if (!isHostManager(actor.role)) throw new AuthRequestError("forbidden");
  return actor;
}

export function requireAdmin(c: Context): string {
  return requireAdminActor(c).id;
}
