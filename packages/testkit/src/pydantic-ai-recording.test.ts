import { readFileSync } from "node:fs";
import type { BaseEvent } from "@ag-ui/core";
import { verifyEvents } from "@ag-ui/client";
import { from, lastValueFrom, toArray } from "rxjs";
import { describe, expect, test } from "vitest";
import { createIngress } from "@ownbot/runner/agui/ingress.ts";
import { PYDANTIC_AI, recordedRun } from "./agui-remote-fixtures.ts";

/**
 * Archived recording of the removed Pydantic AI sample (recorded/pydantic-ai.json), without a database: every run
 * passes OwnBot's ingress unchanged, and the agent's own prompt is how the system prompt reaches its
 * model (OwnBot sends none; a client's system message is stripped).
 */

const IDS = { threadId: "ownbot-thread", runId: "ownbot-run" };
const PROMPT = readFileSync(new URL("./recorded/pydantic-ai-system.md", import.meta.url), "utf8").trim();

describe("pydantic-ai recording", () => {
  test.each(PYDANTIC_AI.runs.map((run) => [run.name, run] as const))("%s: passes the ingress and verifies", async (_name, run) => {
    expect(run.status).toBe(200);
    const ingress = createIngress(IDS);
    const out = run.frames.flatMap((frame) => ingress.accept(JSON.stringify(frame)));
    expect(ingress.outcome).toEqual({ kind: "finished" });
    // The executor sends OwnBot's own RUN_STARTED; the ingress swallows the agent's.
    await lastValueFrom(from([{ type: "RUN_STARTED", ...IDS } as BaseEvent, ...out]).pipe(verifyEvents(), toArray()));
    const dropped = Object.fromEntries(ingress.dropped);
    expect(dropped).toEqual({});
  });

  test("an approval ends as an interrupt OwnBot accepts: reason tool_call, the call's id, editedArgs optional", () => {
    const asked = recordedRun("ask");
    const outcome = asked.frames.at(-1)!.outcome as { type: string; interrupts: Array<Record<string, unknown>> };
    expect(outcome.type).toBe("interrupt");
    expect(outcome.interrupts).toEqual([
      expect.objectContaining({ id: "int-call_delete_1", reason: "tool_call", toolCallId: "call_delete_1" }),
    ]);
    expect(outcome.interrupts[0]!.responseSchema).toEqual({
      type: "object",
      properties: { approved: { type: "boolean" }, editedArgs: { type: "object" }, reason: { type: "string" } },
      required: ["approved"],
    });
    const ingress = createIngress(IDS);
    const out = asked.frames.flatMap((frame) => ingress.accept(JSON.stringify(frame)));
    expect(out.at(-1)).toMatchObject({ outcome: { type: "interrupt", interrupts: [{ id: "int-call_delete_1", toolCallId: "call_delete_1" }] } });
  });

  test("the model gets prompts/system.md as the only system message, first, on every request", () => {
    const requests = PYDANTIC_AI.runs.flatMap((run) => run.llmRequests);
    expect(requests.length).toBe(6);
    for (const request of requests) {
      const system = request.messages.filter((message) => message.role === "system" || message.role === "developer");
      expect(system).toEqual([{ role: "system", content: PROMPT }]);
      expect(request.messages[0]).toEqual({ role: "system", content: PROMPT });
    }
  });

  test("a client's system message never reaches the model", () => {
    const run = recordedRun("client-system");
    expect(JSON.stringify(run.request.messages)).toContain("CLIENT-SYSTEM-SENTINEL");
    expect(JSON.stringify(run.llmRequests)).not.toContain("CLIENT-SYSTEM-SENTINEL");
  });

  test.each([
    ["ask", "approve", "call_delete_1", "SIG-DELETE-1"],
    ["ask-rejected", "reject", "call_delete_2", "SIG-DELETE-2"],
  ])("provider state round trip: %s streams the call's signature, %s gets it back to the model", (askName, resumeName, callId, signature) => {
    // The agent streams it after the call's TOOL_CALL_END; the ingress keeps it.
    const asked = recordedRun(askName);
    const types = asked.frames.map((frame) => frame.type);
    const state = asked.frames.find((frame) => frame.type === "REASONING_ENCRYPTED_VALUE" && frame.entityId === callId);
    expect(state).toMatchObject({ subtype: "tool-call" });
    expect(types.indexOf("REASONING_ENCRYPTED_VALUE")).toBeGreaterThan(types.indexOf("TOOL_CALL_END"));
    expect(state!.encryptedValue as string).toContain(signature);
    const ingress = createIngress(IDS);
    const out = asked.frames.flatMap((frame) => ingress.accept(JSON.stringify(frame)));
    expect(out).toContainEqual({ type: "REASONING_ENCRYPTED_VALUE", subtype: "tool-call", entityId: callId, encryptedValue: state!.encryptedValue });

    // Sent back as the call's encryptedValue (as OwnBot's transcript does), the agent restores it:
    // the resumed run's model request carries the call with its extra_content.
    const resumed = recordedRun(resumeName);
    const sent = (resumed.request.messages as Array<{ toolCalls?: Array<{ id: string; encryptedValue?: string }> }>).flatMap((message) => message.toolCalls ?? []);
    expect(sent).toEqual([expect.objectContaining({ id: callId, encryptedValue: state!.encryptedValue })]);
    const calls = resumed.llmRequests[0]!.messages.flatMap((message) => (message as { tool_calls?: Array<Record<string, unknown>> }).tool_calls ?? []);
    expect(calls).toEqual([expect.objectContaining({ id: callId, extra_content: { google: { thought_signature: signature } } })]);
  });
});
