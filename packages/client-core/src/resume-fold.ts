import { EventType, type BaseEvent } from "@ag-ui/client";
import type { ChatModelRunResult, ToolCallMessagePart, ThreadAssistantMessagePart, ThreadAssistantMessage } from "@assistant-ui/core";
import { PLAN_ACTIVITY, PlanActivitySchema, A2UI_ACTIVITY, A2UI_PART_NAME, A2UI_PREVIEW_ACTIVITY, readA2uiActivity, readRichUiPreview, SANDBOX_COMMAND_ACTIVITY, type SandboxCommandActivity, SandboxCommandActivitySchema, applySandboxCommandPatch } from "@ownbot/contracts";
import { visibleReasoningText } from "./live-reasoning.js";

/** The data part react-ag-ui makes of a sandbox.command activity (run-aggregator: "agui-activity/<activityType>"). */
export const ACTIVITY_PART_NAME = `agui-activity/${SANDBOX_COMMAND_ACTIVITY}`;
/** The data part react-ag-ui makes of a PLAN activity: the run's plan (contracts plan.ts). */
export const PLAN_PART_NAME = `agui-activity/${PLAN_ACTIVITY}`;

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return text; }
}
function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Rebuilds the ordered run output for reconnect, including reasoning and nested subagents. */
export function foldResumeEvents(events: readonly BaseEvent[]): ChatModelRunResult {
  const scopes = new Map<string, ThreadAssistantMessagePart[]>();
  const partsOf = (scope: string) => {
    let parts = scopes.get(scope);
    if (!parts) { parts = []; scopes.set(scope, parts); }
    return parts;
  };
  const tools = new Map<string, ToolCallMessagePart>();
  const reasoning = new Map<string, { parts: ThreadAssistantMessagePart[]; index: number }>();
  const textIndices = new Map<string, number>();
  const openText = new Map<string, Map<string, number>>();
  const surfaces = new Map<string, { parts: ThreadAssistantMessagePart[]; index: number; revision: number }>();
  const transientParts = new Set<ThreadAssistantMessagePart>();
  const activityParts = new Map<string, { parts: ThreadAssistantMessagePart[]; index: number; content: SandboxCommandActivity }>();
  const planParts = new Map<string, { parts: ThreadAssistantMessagePart[]; index: number }>();
  const subagents = new Map<string, { parentToolCallId: string; name: string; description?: string; result?: string; parentSubagentRunId?: string; status: ThreadAssistantMessage["status"] }>();
  let status: ChatModelRunResult["status"];
  for (const event of events) {
    const data = event as unknown as Record<string, unknown>;
    const scope = typeof data.subagentRunId === "string" ? data.subagentRunId : "";
    const parts = partsOf(scope);
    const id = typeof data.messageId === "string" ? data.messageId : undefined;
    const callId = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
    switch (event.type) {
      case EventType.REASONING_MESSAGE_START:
        if (id === undefined) break;
        reasoning.set(id, { parts, index: parts.length });
        parts.push({ type: "reasoning", text: "", ...(event.timestamp !== undefined ? { timing: { startedAt: event.timestamp } } : {}), providerMetadata: { agui: { reasoningId: id } } });
        textIndices.delete(scope);
        break;
      case EventType.REASONING_MESSAGE_CONTENT: {
        const position = id === undefined ? undefined : reasoning.get(id);
        const part = position?.parts[position.index];
        if (position && part?.type === "reasoning" && typeof data.delta === "string") position.parts[position.index] = { ...part, text: part.text + data.delta };
        break;
      }
      case EventType.REASONING_MESSAGE_END: {
        const position = id === undefined ? undefined : reasoning.get(id);
        const part = position?.parts[position.index];
        const meta = objectValue(objectValue(data.metadata)?.ownbot);
        if (position && part?.type === "reasoning") position.parts[position.index] = { ...part,
          ...(part.timing && event.timestamp !== undefined ? { timing: { ...part.timing, completedAt: event.timestamp } } : {}),
          providerMetadata: { ...part.providerMetadata, ownbot: { truncated: meta?.truncated === true, interrupted: meta?.interrupted === true } } };
        break;
      }
      case EventType.TEXT_MESSAGE_START: {
        textIndices.delete(scope);
        if (id === undefined) break;
        // Match live rendering: an open text message keeps its place across intervening tool frames.
        const positions = openText.get(scope) ?? new Map<string, number>();
        openText.set(scope, positions);
        positions.set(id, parts.length);
        parts.push({ type: "text", text: "" });
        break;
      }
      case EventType.TEXT_MESSAGE_END:
        if (id !== undefined) openText.get(scope)?.delete(id);
        textIndices.delete(scope);
        break;
      case EventType.TEXT_MESSAGE_CONTENT: {
        let index = (id === undefined ? undefined : openText.get(scope)?.get(id)) ?? textIndices.get(scope);
        if (index === undefined) { index = parts.length; textIndices.set(scope, index); parts.push({ type: "text", text: "" }); }
        const part = parts[index];
        if (part?.type === "text" && typeof data.delta === "string") parts[index] = { type: "text", text: part.text + data.delta };
        break;
      }
      case EventType.TOOL_CALL_START:
        if (callId === undefined || typeof data.toolCallName !== "string") break;
        if (!tools.has(callId)) parts.push({ type: "tool-call", toolCallId: callId, toolName: data.toolCallName, args: {}, argsText: "" });
        tools.set(callId, { type: "tool-call", toolCallId: callId, toolName: data.toolCallName, args: {}, argsText: "" });
        textIndices.delete(scope);
        break;
      case EventType.TOOL_CALL_ARGS: {
        const part = callId === undefined ? undefined : tools.get(callId);
        if (part && typeof data.delta === "string") {
          const argsText = part.argsText + data.delta;
          tools.set(part.toolCallId, { ...part, argsText, args: (objectValue(parseJson(argsText)) ?? {}) as ToolCallMessagePart["args"] });
        }
        break;
      }
      case EventType.TOOL_CALL_RESULT: {
        const part = callId === undefined ? undefined : tools.get(callId);
        if (part && typeof data.content === "string") tools.set(part.toolCallId, { ...part, result: parseJson(data.content) });
        break;
      }
      case EventType.ACTIVITY_DELTA:
      case EventType.ACTIVITY_SNAPSHOT: {
        if (data.activityType === A2UI_ACTIVITY || data.activityType === A2UI_PREVIEW_ACTIVITY) {
          const committed = event.type === EventType.ACTIVITY_SNAPSHOT && data.activityType === A2UI_ACTIVITY;
          const surface = committed ? readA2uiActivity(data) : readRichUiPreview(data);
          if (!surface) break;
          const known = surfaces.get(surface.surfaceId);
          const revision = "revision" in surface ? surface.revision : 0;
          if (known && known.revision > 0 && known.revision >= revision) break;
          const part = { type: "data" as const, name: A2UI_PART_NAME, data: surface };
          if (known) {
            transientParts.delete(known.parts[known.index]!);
            known.parts[known.index] = part;
            known.revision = revision;
          } else {
            surfaces.set(surface.surfaceId, { parts, index: parts.length, revision });
            parts.push(part);
          }
          if (!committed) transientParts.add(part);
          textIndices.delete(scope);
          break;
        }
        if (event.type === EventType.ACTIVITY_DELTA) {
          const known = id === undefined ? undefined : activityParts.get(id);
          const next = known ? applySandboxCommandPatch(known.content, data.patch) : null;
          if (!known || !next) break;
          known.content = next;
          known.parts[known.index] = { type: "data", name: ACTIVITY_PART_NAME, data: next };
          break;
        }
        if (data.activityType === PLAN_ACTIVITY) {
          // One plan part per run, where the plan first showed; each snapshot replaces it.
          const plan = PlanActivitySchema.safeParse(data.content);
          if (id === undefined || scope !== "" || !plan.success) break;
          const known = planParts.get(id);
          if (known && data.replace === false) break;
          const part = { type: "data" as const, name: PLAN_PART_NAME, data: plan.data };
          if (known) known.parts[known.index] = part;
          else {
            planParts.set(id, { parts, index: parts.length });
            parts.push(part);
          }
          textIndices.delete(scope);
          break;
        }
        // As react-ag-ui does live: the activity is a data part of the message, after the call it shows.
        const content = SandboxCommandActivitySchema.safeParse(data.content);
        if (id === undefined || data.activityType !== SANDBOX_COMMAND_ACTIVITY || !content.success) break;
        const known = activityParts.get(id);
        if (known && data.replace === false) break;
        const part = { type: "data" as const, name: ACTIVITY_PART_NAME, data: content.data };
        if (known) {
          known.parts[known.index] = part;
          known.content = content.data;
        } else {
          activityParts.set(id, { parts, index: parts.length, content: content.data });
          parts.push(part);
        }
        textIndices.delete(scope);
        break;
      }
      case EventType.SUBAGENT_STARTED:
        if (scope && typeof data.parentToolCallId === "string") subagents.set(scope, {
          parentToolCallId: data.parentToolCallId, name: typeof data.name === "string" ? data.name : "",
          ...(typeof data.description === "string" ? { description: data.description } : {}),
          ...(typeof data.parentSubagentRunId === "string" ? { parentSubagentRunId: data.parentSubagentRunId } : {}),
          status: { type: "running" },
        });
        break;
      case EventType.SUBAGENT_FINISHED:
      case EventType.SUBAGENT_ERROR: {
        const child = subagents.get(scope);
        if (child && event.type === EventType.SUBAGENT_FINISHED && typeof data.result === "string") child.result = data.result;
        if (child) child.status = event.type === EventType.SUBAGENT_ERROR ? { type: "incomplete", reason: "error" }
          : objectValue(data.outcome)?.type === "suspended" ? { type: "requires-action", reason: "interrupt" } : { type: "complete", reason: "unknown" };
        break;
      }
      case EventType.RUN_FINISHED:
        status = { type: "complete", reason: "unknown" };
        break;
      case EventType.RUN_ERROR:
        status = event.code === "cancelled" ? { type: "incomplete", reason: "cancelled" }
          : { type: "incomplete", reason: "error", error: "The run failed." };
        break;
    }
  }
  const materialize = (scope: string, seen: ReadonlySet<string>): ThreadAssistantMessagePart[] => partsOf(scope)
    .filter((part) => part.type !== "text" || part.text !== "")
    .filter((part) => !transientParts.has(part) || (!status && part.type === "data" && objectValue(part.data)?.status !== "removed"))
    .map((part) => {
    if (part.type === "reasoning") return { ...part, text: visibleReasoningText(part.text) };
    if (part.type !== "tool-call") return part;
    const call = tools.get(part.toolCallId) ?? part;
    const messages: ThreadAssistantMessage[] = [];
    if (seen.size < 16) for (const [id, child] of subagents) {
      if (child.parentToolCallId !== call.toolCallId || seen.has(id)) continue;
      messages.push({ id, role: "assistant", createdAt: new Date(0), status: child.status,
        content: materialize(id, new Set([...seen, id])),
        metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: { agui: {
          name: child.name,
          ...(child.description !== undefined ? { description: child.description } : {}),
          ...(child.result !== undefined ? { result: child.result } : {}),
          ...(child.parentSubagentRunId !== undefined ? { parentSubagentRunId: child.parentSubagentRunId } : {}),
        } } },
      });
    }
    return messages.length ? { ...call, messages } : call;
  });
  return { content: materialize("", new Set()),
    status: status ?? { type: "incomplete", reason: "error", error: "The run ended without a terminal event." } };
}
