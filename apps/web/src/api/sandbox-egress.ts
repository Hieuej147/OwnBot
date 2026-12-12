import { type SandboxEgress, type SandboxEgressBody, type WebAccessBody, SandboxEgressResponseSchema } from "@ownbot/contracts";
import { apiJson } from "./client";

const path = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/sandbox/egress`;

/** The bot's sandbox network allowlist: the owner's hosts, what the operator allows of them. */
export async function getSandboxEgress(botId: string): Promise<SandboxEgress> {
  return SandboxEgressResponseSchema.parse(await apiJson<unknown>(path(botId))).egress;
}

export async function putSandboxEgress(botId: string, body: SandboxEgressBody): Promise<SandboxEgress> {
  const init: RequestInit = { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  return SandboxEgressResponseSchema.parse(await apiJson<unknown>(path(botId), init)).egress;
}

export async function setSandboxWebAccess(botId: string, body: WebAccessBody): Promise<SandboxEgress> {
  const init: RequestInit = { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  return SandboxEgressResponseSchema.parse(await apiJson<unknown>(path(botId), init)).egress;
}
