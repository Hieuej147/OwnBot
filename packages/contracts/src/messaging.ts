import { z } from "zod";

export const MessagingProviderSchema = z.enum(["slack", "teams"]);
export type MessagingProvider = z.infer<typeof MessagingProviderSchema>;
const credential = z.string().trim().min(1).max(4096);
export const MessagingCredentialSchema = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("slack"), signingSecret: credential, botToken: credential }).strict(),
  z.object({ provider: z.literal("teams"), appId: z.string().uuid().transform((value) => value.toLowerCase()), clientSecret: credential }).strict(),
]);
export type MessagingCredential = z.infer<typeof MessagingCredentialSchema>;
export const MessagingIntegrationSchema = z.object({ id: z.string().uuid(), provider: MessagingProviderSchema, enabled: z.boolean(), configured: z.boolean(), revision: z.number().int().positive() });
export const MessagingIntegrationListSchema = z.object({ integrations: z.array(MessagingIntegrationSchema), providers: z.array(MessagingProviderSchema) });
const externalId = z.string().trim().min(1).max(1024).refine((value) => !value.includes("\0"), "Identifier contains a null character");
export const MessagingBindingBodySchema = z.object({
  provider: MessagingProviderSchema, workspaceId: externalId, channelId: externalId, senderId: externalId,
  replyEnabled: z.boolean(),
}).strict();
export type MessagingBindingBody = z.infer<typeof MessagingBindingBodySchema>;
export const MessagingBindingSchema = MessagingBindingBodySchema.extend({ id: z.string().uuid(), enabled: z.boolean(), revision: z.number().int().positive() });
export const MessagingBindingListSchema = z.object({ bindings: z.array(MessagingBindingSchema) });
export const MessagingBindingResponseSchema = z.object({ binding: MessagingBindingSchema });
export type MessagingBinding = z.infer<typeof MessagingBindingSchema>;

export const MESSAGING_MEMORY_LIMIT = 32;
export const MESSAGING_MEMORY_MAX_CHARACTERS = 500;
export const MESSAGING_REMEMBER_TOOL = "messaging_remember";
export const MESSAGING_FORGET_MEMORY_TOOL = "messaging_forget_memory";
export const MESSAGING_MEMORY_TOOLS: readonly string[] = [MESSAGING_REMEMBER_TOOL, MESSAGING_FORGET_MEMORY_TOOL];

const memoryText = z.string().trim().min(1).max(MESSAGING_MEMORY_MAX_CHARACTERS)
  .refine((value) => !value.includes("\0"), "Memory contains a null character");
export const MessagingRememberInputSchema = z.object({ text: memoryText.describe("A standing fact or preference for this messaging channel.") }).strict();
export const MessagingForgetMemoryInputSchema = z.object({ memoryId: z.string().uuid().describe("ID of the fact in the saved memory list for this channel.") }).strict();
export const MessagingMemorySchema = z.object({ id: z.string().uuid(), text: memoryText, createdAt: z.string().datetime() });
export const MessagingMemoryListSchema = z.object({ memories: z.array(MessagingMemorySchema).max(MESSAGING_MEMORY_LIMIT) });
export type MessagingMemory = z.infer<typeof MessagingMemorySchema>;

export const MessagingConversationKindSchema = z.enum(["channel", "direct", "unknown"]);
export type MessagingConversationKind = z.infer<typeof MessagingConversationKindSchema>;

/** Normalized only after provider verification; identifiers never become OwnBot resource IDs. */
export const MessagingInboundSchema = z.object({
  provider: MessagingProviderSchema, workspaceId: externalId, channelId: externalId, senderId: externalId,
  eventId: externalId, messageId: externalId, conversationId: externalId, conversationKind: MessagingConversationKindSchema,
  text: z.string().min(1).max(16_384).refine((value) => !value.includes("\0"), "Message contains a null character"), serviceUrl: z.string().url().max(2048).optional(),
}).strict();
export type MessagingInbound = z.infer<typeof MessagingInboundSchema>;
export const MessagingDeliveryStatusSchema = z.enum(["pending", "sending", "sent", "failed", "uncertain", "cancelled"]);
export type MessagingDeliveryStatus = z.infer<typeof MessagingDeliveryStatusSchema>;
export const MessagingDeliverySchema = z.object({
  id: z.string().uuid(), threadId: z.string().uuid(), runId: z.string().uuid(), provider: MessagingProviderSchema,
  status: MessagingDeliveryStatusSchema, attempts: z.number().int().nonnegative(), createdAt: z.string().datetime(),
});
export const MessagingDeliveryListSchema = z.object({ deliveries: z.array(MessagingDeliverySchema) });
