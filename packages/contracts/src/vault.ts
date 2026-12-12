import { z } from "zod";
import { VaultApiKeySchema } from "./api-keys.ts";
import { WebsiteLoginSchema } from "./website-logins.ts";

const vaultId = z.string().uuid();
const usage = { lastUsedAt: z.string().datetime().nullable() };

export const VaultResponseSchema = z.object({
  enabled: z.boolean(),
  keys: z.array(VaultApiKeySchema),
  ownBots: z.array(z.object({ id: vaultId, name: z.string() })),
  logins: z.array(WebsiteLoginSchema.extend({ botId: vaultId, ...usage })),
  configuredMcp: z.array(z.object({
    id: vaultId, name: z.string(), createdAt: z.string().datetime(), updatedAt: z.string().datetime(), ...usage,
    serverId: vaultId, serverName: z.string(), botIds: z.array(vaultId),
  })),
  personalMcp: z.array(z.object({
    id: vaultId, name: z.string(), createdAt: z.string().datetime().nullable(), ...usage,
    serverId: vaultId, serverRevision: z.number().int(), enabled: z.boolean(), botIds: z.array(vaultId),
  })),
});
export type Vault = z.infer<typeof VaultResponseSchema>;
export const RemoveMcpSecretSchema = z.object({ serverIds: z.array(vaultId).min(1).max(100) }).strict();
