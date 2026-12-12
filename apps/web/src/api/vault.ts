import { SecretRequestsResponseSchema, VaultResponseSchema, type AnswerSecretBody, type VaultApiKeyUpdate } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

export async function getSecretRequests() {
  return SecretRequestsResponseSchema.parse(await apiJson("/api/vault/requests")).requests;
}

export async function answerSecretRequest(id: string, body: AnswerSecretBody) {
  await apiNoContent(`/api/vault/requests/${encodeURIComponent(id)}/answer`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    cache: "no-store", redirect: "error",
  });
}

export async function getVault() {
  return VaultResponseSchema.parse(await apiJson("/api/vault", { cache: "no-store" }));
}

export async function updateVaultKey(id: string, body: VaultApiKeyUpdate) {
  await apiNoContent(`/api/vault/keys/${encodeURIComponent(id)}`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    cache: "no-store", redirect: "error",
  });
}

export async function deleteVaultKey(id: string) {
  await apiNoContent(`/api/vault/keys/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function deleteConfiguredMcpSecret(id: string, serverIds: string[]) {
  await apiNoContent(`/api/vault/mcp-secrets/${encodeURIComponent(id)}/remove`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ serverIds }),
  });
}
