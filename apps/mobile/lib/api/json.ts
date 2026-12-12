import type { ZodType, ZodTypeDef } from "zod";
import type { HostRequest } from "./host";

export class HostResponseError extends Error {
  /** `code` and `reason` are the server's fixed identifiers, such as invalid_endpoint_url. */
  constructor(readonly status: number, readonly code?: string, readonly reason?: string) { super(`OwnBot returned HTTP ${status}.`); }
}

async function checked(request: HostRequest, path: string, init?: RequestInit): Promise<Response> {
  const response = await request(path, init);
  if (response.ok) return response;
  const body = await response.json().catch(() => undefined) as { error?: unknown; reason?: unknown } | null | undefined;
  const text = (value: unknown) => typeof value === "string" ? value : undefined;
  throw new HostResponseError(response.status, text(body?.error), text(body?.reason));
}

export async function hostJson<T>(request: HostRequest, path: string, schema: ZodType<T, ZodTypeDef, unknown>, init?: RequestInit): Promise<T> {
  const response = await checked(request, path, init);
  const parsed = schema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) throw new Error("OwnBot returned an invalid response.");
  return parsed.data;
}

/** For routes that answer without a body the app uses. */
export async function hostEmpty(request: HostRequest, path: string, init?: RequestInit): Promise<void> {
  const response = await checked(request, path, init);
  await response.body?.cancel();
}

export function jsonInit(method: "POST" | "PUT" | "PATCH" | "DELETE", body: object, signal?: AbortSignal): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) };
}
