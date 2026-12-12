import type { Context } from "hono";
import { RoutineHookError, ROUTINE_HOOK_MAX_BYTES } from "../services/routine-hooks.ts";

/**
 * The declared size, checked before the routine is looked up, so the answer says nothing about
 * whether it exists. A delivery must declare it: the body is never buffered unbounded.
 */
export function declaredLength(request: Request): number {
  const length = request.headers.get("content-length");
  if (!length || !/^\d{1,15}$/.test(length)) throw new RoutineHookError("length_required");
  const bytes = Number(length);
  if (bytes > ROUTINE_HOOK_MAX_BYTES) throw new RoutineHookError("body_too_large");
  return bytes;
}

/** Reads at most the declared length, and never more than the cap. */
export async function readBody(request: Request, declared: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const result = new Uint8Array(declared);
  let total = 0;
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    if (total + item.value.byteLength > declared) { void reader.cancel().catch(() => {}); throw new RoutineHookError("body_too_large"); }
    result.set(item.value, total);
    total += item.value.byteLength;
  }
  return result.subarray(0, total);
}

/** Signed deliveries use the same trusted client address as public authentication. */
export function clientAddress(c: Context): string {
  return c.get("clientIp") ?? "unknown";
}
