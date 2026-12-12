import { z } from "zod";

export const StoredReasoningSchema = z.object({
  truncated: z.boolean(),
  interrupted: z.boolean(),
  startedAt: z.number().finite().nonnegative(),
  endedAt: z.number().finite().nonnegative(),
  spanId: z.string(),
});
export type StoredReasoning = z.infer<typeof StoredReasoningSchema>;

/** Standard AG-UI 0.0.59 contract without a framework dependency. */
export type ReasoningKind = "summary" | "text";
export interface ReasoningStreamPart {
  phase: "start" | "delta" | "end";
  id: string;
  delta?: string;
  kind?: ReasoningKind;
}
type Scope = { messageId: string; timestamp: number; subagentRunId?: string };
export type ReasoningEvent = Scope & (
  | { type: "REASONING_START" | "REASONING_END" }
  | { type: "REASONING_MESSAGE_START"; role: "reasoning" }
  | { type: "REASONING_MESSAGE_CONTENT"; delta: string }
  | { type: "REASONING_MESSAGE_END"; metadata?: { ownbot: { truncated: boolean; interrupted?: boolean; kind?: ReasoningKind } } }
);
export const REASONING_MAX_BYTES = { block: 16 * 1024, run: 64 * 1024 } as const;
export class ReasoningSequenceError extends Error {
  constructor() { super("invalid reasoning sequence"); }
}
export type ReasoningFrame = { type: string; timestamp?: number; [key: string]: unknown };
const utf8 = new TextEncoder();

/**
 * How much of MESSAGE_END metadata.ownbot a gate keeps: all of it from the built-in runtime (its
 * mapper derives kind/interrupted), only the truncated/interrupted flags from frames that already
 * crossed an OwnBot ingress gate (it dropped the agent's metadata and set those flags itself), none
 * at the ingress itself.
 */
export type ReasoningMetadataTrust = "trusted" | "flags" | "none";

/**
 * One per run. At most one reasoning message is open per scope (root or subagent): clients render
 * one active reasoning part per scope, so a second MESSAGE_START while one is open is out of order.
 */
export function createReasoningGate(
  limits: { block: number; run: number } = REASONING_MAX_BYTES,
  options: { metadata?: ReasoningMetadataTrust } = {},
) {
  type Block = { scope: Scope; messageId?: string; open: boolean; implicit: boolean; chunk: boolean; bytes: number; truncated: boolean; started: boolean };
  let blocks = new Map<string, Block>();
  const usedMessages = new Set<string>();
  let total = 0;
  const fail = (): never => { throw new ReasoningSequenceError(); };
  return function accept<T extends { type: string; timestamp?: number }>(event: T): Array<T | ReasoningEvent> {
    const frame = event as unknown as ReasoningFrame;
    if (frame.type === "REASONING_ENCRYPTED_VALUE") return [event];
    // Only active spans are copied; historical ids are append-only.
    const previous = blocks;
    const previousTotal = total;
    blocks = new Map([...blocks].map(([id, block]) => [id, { ...block }]));
    const added: string[] = [];
    const output: Array<T | ReasoningEvent> = [];
    const timestamp = Date.now();
    const owner = typeof frame.subagentRunId === "string" ? frame.subagentRunId : undefined;
    const common = (messageId: string): Scope => ({ messageId, timestamp, ...(owner === undefined ? {} : { subagentRunId: owner }) });
    const endSpan = (block: Block) => {
      output.push({ type: "REASONING_END", ...block.scope, timestamp });
      blocks.delete(block.scope.messageId);
    };
    const endMessage = (block: Block, interrupted = false, metadata?: unknown) => {
      if (!block.open || !block.messageId) return fail();
      const trust = options.metadata ?? "none";
      const meta = trust === "none" ? undefined : (metadata as { ownbot?: { kind?: unknown; truncated?: unknown; interrupted?: unknown } } | undefined)?.ownbot;
      const kind = trust === "trusted" ? meta?.kind : undefined;
      output.push({ type: "REASONING_MESSAGE_END", ...block.scope, timestamp, messageId: block.messageId,
        metadata: { ownbot: { truncated: block.truncated || meta?.truncated === true,
          ...(interrupted || meta?.interrupted === true ? { interrupted: true } : {}),
          ...(kind === "text" || kind === "summary" ? { kind } : {}) } } });
      block.open = false;
      block.chunk = false;
      if (block.implicit) endSpan(block);
    };
    const startMessage = (block: Block, messageId: string, chunk: boolean) => {
      if (block.open || usedMessages.has(messageId) || block.scope.subagentRunId !== owner) return fail();
      if ([...blocks.values()].some((other) => other.open && other.scope.subagentRunId === owner)) return fail();
      usedMessages.add(messageId);
      added.push(messageId);
      // The first message of a span starts when its span did (clients time a part from there).
      const startedAt = block.started ? timestamp : block.scope.timestamp;
      Object.assign(block, { messageId, open: true, chunk, bytes: 0, truncated: false, started: true });
      output.push({ type: "REASONING_MESSAGE_START", role: "reasoning", ...common(messageId), timestamp: startedAt });
    };
    const content = (block: Block, delta: string) => {
      if (block.truncated) return;
      const remaining = Math.max(0, Math.min(limits.block - block.bytes, limits.run - total));
      let text = "";
      let bytes = 0;
      for (const char of delta) {
        const size = utf8.encode(char).length;
        if (bytes + size > remaining) break;
        text += char;
        bytes += size;
      }
      block.truncated ||= text !== delta;
      block.bytes += bytes;
      total += bytes;
      if (text) output.push({ type: "REASONING_MESSAGE_CONTENT", delta: text, ...common(block.messageId!) });
    };
    try {
      const terminal = frame.type === "RUN_FINISHED" || frame.type === "RUN_ERROR";
      if (terminal) {
        for (const block of blocks.values()) {
          if (block.open) endMessage(block, true);
          if (blocks.has(block.scope.messageId)) endSpan(block);
        }
        return [...output, event];
      }
      for (const block of blocks.values()) {
        if (!block.implicit && block.chunk && block.scope.subagentRunId === owner && frame.type === "REASONING_MESSAGE_CHUNK" && typeof frame.messageId === "string" && frame.messageId !== block.messageId) endMessage(block);
        if (block.implicit && block.chunk && block.scope.subagentRunId === owner &&
          !["REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END", "REASONING_END"].includes(frame.type) &&
          (frame.type !== "REASONING_MESSAGE_CHUNK" || (frame.messageId !== undefined && frame.messageId !== block.messageId))) endMessage(block);
      }
      if (!frame.type.startsWith("REASONING_")) return [...output, event];
      const current = [...blocks.values()].find((b) => b.open && b.chunk && b.scope.subagentRunId === owner);
      const id = typeof frame.messageId === "string" ? frame.messageId : frame.type === "REASONING_MESSAGE_CHUNK" ? current?.messageId : undefined;
      if (!id) return fail();
      const byMessage = [...blocks.values()].find((b) => b.messageId === id && b.open);
      const idle = () => blocks.get(id) ?? [...blocks.values()].reverse().find((b) => !b.open && b.scope.subagentRunId === owner);
      const startSpan = (implicit: boolean) => {
        if (blocks.has(id)) return fail();
        const block: Block = { scope: common(id), open: false, implicit, chunk: false, bytes: 0, truncated: false, started: false };
        blocks.set(id, block);
        output.push({ type: "REASONING_START", ...common(id) });
        return block;
      };
      switch (frame.type) {
        case "REASONING_START": startSpan(false); break;
        case "REASONING_MESSAGE_START": {
          if (frame.role !== "reasoning") return fail();
          // No enclosing span: one is opened for this message alone, as CHUNK does.
          const block = idle() ?? startSpan(true);
          startMessage(block, id, false);
          break;
        }
        case "REASONING_MESSAGE_CHUNK": {
          const block = byMessage ?? idle() ?? startSpan(true);
          if (!block.open) startMessage(block, id, true);
          if (!block.chunk || block.scope.subagentRunId !== owner || typeof frame.delta !== "string") return fail();
          content(block, frame.delta);
          if (frame.delta === "") endMessage(block);
          break;
        }
        case "REASONING_MESSAGE_CONTENT":
          if (!byMessage || byMessage.scope.subagentRunId !== owner || typeof frame.delta !== "string") return fail();
          content(byMessage, frame.delta);
          break;
        case "REASONING_MESSAGE_END":
          if (!byMessage || byMessage.scope.subagentRunId !== owner) return fail();
          endMessage(byMessage, false, frame.metadata);
          break;
        case "REASONING_END": {
          const block = blocks.get(id);
          if (!block || block.scope.subagentRunId !== owner || (block.open && !block.chunk)) return fail();
          if (block.open) endMessage(block);
          if (blocks.has(id)) endSpan(block);
          break;
        }
        default: return fail();
      }
      return output;
    } catch (error) {
      blocks = previous;
      total = previousTotal;
      for (const id of added) usedMessages.delete(id);
      throw error;
    }
  };
}
