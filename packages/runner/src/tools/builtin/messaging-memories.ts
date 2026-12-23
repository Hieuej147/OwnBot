import {
  MESSAGING_FORGET_MEMORY_TOOL, MESSAGING_MEMORY_LIMIT, MESSAGING_MEMORY_MAX_CHARACTERS, MESSAGING_REMEMBER_TOOL,
  MessagingForgetMemoryInputSchema, MessagingRememberInputSchema,
} from "@ownbot/contracts";
import type { ActionPermit } from "@ownbot/adapter-kit";
import { forgetMessagingMemory, saveMessagingMemory, withRunLease, type DbTransaction } from "@ownbot/db";
import { defineTool } from "../define-tool.ts";
import { ToolRefusedError, type ToolCallContext } from "../types.ts";

async function writeMemory<T>(permit: ActionPermit, context: ToolCallContext, write: (tx: DbTransaction, operationId: string) => Promise<T>): Promise<T> {
  const { effect } = context;
  if (!effect) throw new ToolRefusedError("This call has no recorded effect.");
  context.signal.throwIfAborted();
  context.redeem(permit);
  const action = (tx: DbTransaction) => write(tx, effect.id);
  return effect.lease
    ? withRunLease(context.db, effect.lease, context, action)
    : context.db.transaction(action);
}

function unavailable(status: "direct" | "unavailable"): never {
  throw new ToolRefusedError(status === "direct"
    ? "Messaging memories cannot be changed from a direct message."
    : "This turn does not have a verified messaging channel for memory changes.");
}

export const messagingRemember = defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "memory",
  name: MESSAGING_REMEMBER_TOOL,
  description: `Save a durable fact for this messaging binding immediately. Each fact can be up to ${MESSAGING_MEMORY_MAX_CHARACTERS} characters. A binding keeps up to ${MESSAGING_MEMORY_LIMIT} facts. Use this only in a channel conversation.`,
  inputSchema: MessagingRememberInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute({ text }, permit, context) {
    const result = await writeMemory(permit, context, (tx, operationId) => saveMessagingMemory(tx, { ...context, text, operationId }));
    switch (result.status) {
      case "saved": case "existing": case "replayed": return { memoryId: result.memoryId };
      case "limit": throw new ToolRefusedError(`This binding already has ${MESSAGING_MEMORY_LIMIT} saved memories. Ask which one to forget.`);
      default: return unavailable(result.status);
    }
  },
});

export const messagingForgetMemory = defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "memory",
  name: MESSAGING_FORGET_MEMORY_TOOL,
  description: "Delete a fact from this messaging binding immediately. Use its id from the saved memory list. Use this only in a channel conversation.",
  inputSchema: MessagingForgetMemoryInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute({ memoryId }, permit, context) {
    const result = await writeMemory(permit, context, (tx) => forgetMessagingMemory(tx, { ...context, memoryId }));
    switch (result.status) {
      case "deleted": return { forgotten: true };
      case "not_found": throw new ToolRefusedError("This binding has no memory with that id.");
      default: return unavailable(result.status);
    }
  },
});
