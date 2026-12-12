import { SecretsResponseSchema, SecretResponseSchema } from "@ownbot/contracts";
import { type CreateSecretBody, type RotateSecretBody, type Secret } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

const json = (method: string, body: object): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** A secret by its metadata: no route ever returns a value. */
export async function listSecrets(): Promise<Secret[]> {
  return SecretsResponseSchema.parse(await apiJson<unknown>("/api/secrets")).secrets;
}

export async function createSecret(body: CreateSecretBody): Promise<Secret> {
  return SecretResponseSchema.parse(await apiJson<unknown>("/api/secrets", json("POST", body))).secret;
}

export async function rotateSecret(id: string, body: RotateSecretBody): Promise<Secret> {
  return SecretResponseSchema.parse(await apiJson<unknown>(`/api/secrets/${encodeURIComponent(id)}`, json("PUT", body))).secret;
}

export async function deleteSecret(id: string): Promise<void> {
  await apiNoContent(`/api/secrets/${encodeURIComponent(id)}`, { method: "DELETE" });
}
