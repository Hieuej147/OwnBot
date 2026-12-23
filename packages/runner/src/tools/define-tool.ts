import type { z } from "zod";
import type { ActionPermit } from "@ownbot/adapter-kit";
import type { ActionIntent, AuditTarget } from "@ownbot/contracts";
import type { PreparedToolAction, RegisteredTool, ToolCallContext, ToolContext, ToolPreparationContext } from "./types.ts";

interface ToolDefinition<TSchema extends z.ZodTypeAny, TResult> {
  name: string;
  surfaces?: RegisteredTool["surfaces"];
  description: string;
  guidance?: readonly string[];
  area?: string;
  exposure?: "direct" | "deferred";
  inputSchema: TSchema;
  legacyApprovedInputSchema?: z.ZodType<z.output<TSchema>, z.ZodTypeDef, unknown>;
  intent: ActionIntent;
  recordsEffect?: boolean;
  describe(args: z.output<TSchema>, context: ToolContext): AuditTarget;
  prepare?(args: z.output<TSchema>, context: ToolPreparationContext): Promise<PreparedToolAction>;
  /** The command line a Boundaries rule sees as `command` (run_command); never recorded. */
  commandLine?(args: z.output<TSchema>): string;
  observedTarget?(context: ToolContext): Promise<AuditTarget>;
  recoverCommitted?: NonNullable<RegisteredTool["recoverCommitted"]>;
  /** Receives the raw call before validation, as the governed caller resolves it first. */
  resolveCall?: NonNullable<RegisteredTool["resolveCall"]>;
  execute(args: z.output<TSchema>, permit: ActionPermit, context: ToolCallContext): Promise<TResult>;
}

/** Erases a definition's types; the governed layer only passes arguments its inputSchema parsed. */
export function defineTool<TSchema extends z.ZodTypeAny, TResult>(definition: ToolDefinition<TSchema, TResult>): RegisteredTool {
  return Object.freeze({
    name: definition.name,
    ...(definition.area ? { area: definition.area } : {}),
    ...(definition.surfaces ? { surfaces: Object.freeze([...definition.surfaces]) } : {}),
    description: definition.description,
    ...(definition.guidance ? { guidance: Object.freeze([...definition.guidance]) } : {}),
    ...(definition.exposure ? { exposure: definition.exposure } : {}),
    inputSchema: definition.inputSchema,
    ...(definition.legacyApprovedInputSchema ? { legacyApprovedInputSchema: definition.legacyApprovedInputSchema } : {}),
    intent: definition.intent,
    recordsEffect: definition.recordsEffect ?? (definition.intent === "write"),
    describe: (args: unknown, context: ToolContext) => definition.describe(args as z.output<TSchema>, context),
    ...(definition.prepare ? { prepare: (args: unknown, context: ToolPreparationContext) => definition.prepare!(args as z.output<TSchema>, context) } : {}),
    ...(definition.commandLine ? { commandLine: (args: unknown) => definition.commandLine!(args as z.output<TSchema>) } : {}),
    ...(definition.observedTarget ? { observedTarget: definition.observedTarget } : {}),
    ...(definition.recoverCommitted ? { recoverCommitted: definition.recoverCommitted } : {}),
    ...(definition.resolveCall ? { resolveCall: definition.resolveCall } : {}),
    execute: (args: unknown, permit: ActionPermit, context: ToolCallContext) =>
      definition.execute(args as z.output<TSchema>, permit, context),
  });
}
