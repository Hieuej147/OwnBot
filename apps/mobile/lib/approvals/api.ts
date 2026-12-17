import { AllowRuleResponseSchema, AnswerApprovalBodySchema, ApprovalInboxAnswerResponseSchema, ApprovalInboxSchema,
  NotificationListSchema, SecretRequestsResponseSchema, type AnswerApprovalBody, type AnswerSecretBody, type ProviderToolQualifier } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";

export class AnswerError extends Error {
  constructor(readonly unavailable: boolean, message: string) { super(message); }
}

const json = (body: unknown): RequestInit => ({
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

export async function getApprovalInbox(request: HostRequest, signal: AbortSignal) {
  const response = await request("/api/approvals/inbox", { signal });
  if (!response.ok) throw new Error("Could not check what needs your answer.");
  return ApprovalInboxSchema.parse(await response.json()).items;
}

export async function getSecretRequests(request: HostRequest, signal: AbortSignal) {
  const response = await request("/api/vault/requests", { signal });
  if (!response.ok) throw new Error("Could not check API key requests.");
  return SecretRequestsResponseSchema.parse(await response.json()).requests;
}
export async function listRoutineCompletions(request: HostRequest, signal: AbortSignal) {
  const response = await request("/api/notifications?completion=proposed_done&limit=100", { signal });
  if (!response.ok) throw new Error("Could not check completion requests.");
  return NotificationListSchema.parse(await response.json()).notifications;
}
export async function confirmRoutineCompletion(request: HostRequest, id: string) {
  const response = await request(`/api/notifications/${encodeURIComponent(id)}/complete`, { method: "POST" });
  if (!response.ok) throw new Error("Could not confirm completion.");
}

export async function answerInbox(request: HostRequest, id: string, body: AnswerApprovalBody) {
  const response = await request(`/api/approvals/inbox/${encodeURIComponent(id)}/answer`, json(AnswerApprovalBodySchema.parse(body)));
  if (!response.ok) {
    const failure: unknown = await response.json().catch(() => null);
    const unavailable = response.status === 404 || response.status === 410
      || (failure !== null && typeof failure === "object" && "error" in failure && failure.error === "unknown_interrupt");
    throw new AnswerError(unavailable, unavailable ? "This request is no longer available." : "Could not send your answer. Try again.");
  }
  ApprovalInboxAnswerResponseSchema.parse(await response.json());
}

export async function saveAllowRule(request: HostRequest, botId: string, tool: string, interruptId?: string, providerTool?: ProviderToolQualifier) {
  const response = await request(`/api/bots/${encodeURIComponent(botId)}/policy-rules`,
    json({ tool, interruptId, providerTool }));
  if (!response.ok) throw new Error("Always allow could not be saved. Try again.");
  AllowRuleResponseSchema.parse(await response.json());
}

export async function answerSecret(request: HostRequest, id: string, body: AnswerSecretBody) {
  const response = await request(`/api/vault/requests/${encodeURIComponent(id)}/answer`, json(body));
  if (response.status !== 204) {
    const unavailable = response.status === 404 || response.status === 410;
    throw new AnswerError(unavailable, unavailable ? "This request is no longer available." : "Could not save the answer. Check the key and try again.");
  }
}
