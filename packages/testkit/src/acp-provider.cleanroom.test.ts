import { expect, test } from "vitest";
import type { ProviderEvent } from "@ownbot/adapter-kit";
import { PROVIDER_SESSIONS } from "@ownbot/adapters";
import { memoryProviderProcess, recordingTools } from "./provider-fakes.ts";

async function promptProvider(provider: "antigravity" | "opencode", chunks: readonly string[], events: ProviderEvent[]) {
  const signal = new AbortController().signal;
  const session = await PROVIDER_SESSIONS[provider]!({
    signal, tools: recordingTools(),
    launch: async () => memoryProviderProcess((send) => ({ id, method }) => {
      const respond = (result: object) => send({ id, result, jsonrpc: "2.0" });
      if (method === "initialize") respond({ protocolVersion: 1 });
      if (method === "session/new") respond({ sessionId: "cleanroom-session" });
      if (method === "session/prompt") {
        for (const text of chunks) {
          send({
            jsonrpc: "2.0", method: "session/update", params: {
              sessionId: "cleanroom-session",
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
            },
          });
        }
        respond({ stopReason: "end_turn" });
      }
    }),
  });
  try {
    for await (const event of session.turn({ signal, text: "Report the reading." })) events.push(event);
  } finally {
    await session.close();
  }
}

const outputText = (events: ProviderEvent[]) => events.flatMap((event) => event.type === "text" ? [event.delta] : []).join("");
// Transport marker for a provider diagnostic, with synthetic content.
const diagnostic = "\n\u26a0 ";
const explanation = "The synthetic reading service closed the sample request.";

test("a split server diagnostic that ends the turn fails without leaking into the transcript", async () => {
  const events: ProviderEvent[] = [];
  await expect(promptProvider("antigravity", ["\n", "\u26a0", ` ${explanation}`], events)).rejects.toBeInstanceOf(Error);
  expect(outputText(events)).toBe("");
  expect(events).not.toContainEqual({ type: "done" });
});

test("the same prefix remains ordinary text for another ACP provider", async () => {
  const events: ProviderEvent[] = [];
  await promptProvider("opencode", [diagnostic, explanation], events);
  expect(outputText(events)).toBe(diagnostic + explanation);
  expect(events.at(-1)).toEqual({ type: "done" });
});

test("a rendered warning emoji stays in the model response even across chunks", async () => {
  const events: ProviderEvent[] = [];
  const body = " Unexpected readings require review.";
  await promptProvider("antigravity", ["\n\u26a0", `\ufe0f${body}`], events);
  expect(outputText(events)).toBe(`\n\u26a0\ufe0f${body}`);
  expect(events.at(-1)).toEqual({ type: "done" });
});
