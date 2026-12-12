import type { ZodType, ZodTypeDef } from "zod";
import type { HostRequest } from "./host";

export class HostResponseError extends Error {
  constructor(readonly status: number) { super(`OwnBot returned HTTP ${status}.`); }
}

export async function hostJson<T>(request: HostRequest, path: string, schema: ZodType<T, ZodTypeDef, unknown>, init?: RequestInit): Promise<T> {
  const response = await request(path, init);
  if (!response.ok) throw new HostResponseError(response.status);
  const parsed = schema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) throw new Error("OwnBot returned an invalid response.");
  return parsed.data;
}
