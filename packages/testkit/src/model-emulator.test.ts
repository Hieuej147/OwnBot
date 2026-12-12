import { afterEach, describe, expect, test } from "vitest";
import { type EmulatorInstance, startModelEmulator } from "./model-emulator.ts";

/**
 * The emulator's tool-calls response, read as raw SSE (no SDK): the chunks an OpenAI-compatible
 * provider streams for tool calls.
 */

const emulators: EmulatorInstance[] = [];

afterEach(async () => {
  while (emulators.length > 0) await emulators.pop()!.stop();
});

/** POSTs `body` and returns the parsed `data:` payloads of the SSE response, `[DONE]` as is. */
async function post(emulator: EmulatorInstance, body: unknown): Promise<unknown[]> {
  const response = await fetch(emulator.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return text
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => frame.slice("data: ".length))
    .map((data) => (data === "[DONE]" ? data : JSON.parse(data)));
}

type Choice = { delta: Record<string, unknown>; finish_reason: string | null };
const choice = (data: unknown): Choice => (data as { choices: Choice[] }).choices[0]!;

describe("model emulator tool calls", () => {
  test("streams text, then each call with its arguments cut at splitArgsAt, then finish_reason tool_calls", async () => {
    const emulator = await startModelEmulator([
      {
        response: {
          kind: "tool-calls",
          text: ["Đổi ", "tên"],
          calls: [
            { id: "call_a", name: "rename_thread", arguments: '{"title":"Kế hoạch 🚀"}', splitArgsAt: [5, 12] },
            { id: "call_b", name: "get_current_time", arguments: "{}" },
          ],
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        },
      },
    ]);
    emulators.push(emulator);

    const data = await post(emulator, { model: "emulator", messages: [] });

    expect(data.at(-1)).toBe("[DONE]");
    const chunks = data.slice(0, -1);
    expect(chunks.slice(0, 2).map((chunk) => choice(chunk).delta)).toEqual([{ content: "Đổi " }, { content: "tên" }]);
    expect(chunks.slice(2, 6).map((chunk) => choice(chunk).delta)).toEqual([
      {
        tool_calls: [
          { index: 0, id: "call_a", type: "function", function: { name: "rename_thread", arguments: '{"tit' } },
        ],
      },
      { tool_calls: [{ index: 0, function: { arguments: 'le":"Kế' } }] },
      { tool_calls: [{ index: 0, function: { arguments: ' hoạch 🚀"}' } }] },
      {
        tool_calls: [
          { index: 1, id: "call_b", type: "function", function: { name: "get_current_time", arguments: "{}" } },
        ],
      },
    ]);
    expect(chunks.slice(0, 6).every((chunk) => choice(chunk).finish_reason === null)).toBe(true);
    expect(choice(chunks[6]).delta).toEqual({});
    expect(choice(chunks[6]).finish_reason).toBe("tool_calls");
    expect((chunks[7] as { usage: unknown }).usage).toEqual({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 });
    expect(chunks).toHaveLength(8);
  });

  test("arguments are sent as given, even malformed; no usage chunk without usage", async () => {
    const emulator = await startModelEmulator([
      { response: { kind: "tool-calls", calls: [{ id: "call_x", name: "nope", arguments: '{"a":', splitArgsAt: [0, 99] }] } },
    ]);
    emulators.push(emulator);

    const data = await post(emulator, {});

    expect(data.map((chunk) => (chunk === "[DONE]" ? chunk : choice(chunk)))).toEqual([
      {
        index: 0,
        delta: { tool_calls: [{ index: 0, id: "call_x", type: "function", function: { name: "nope", arguments: '{"a":' } }] },
        finish_reason: null,
      },
      { index: 0, delta: {}, finish_reason: "tool_calls" },
      "[DONE]",
    ]);
  });

  test("a call's extra_content rides on its first delta; reasoning_details come before the calls", async () => {
    const emulator = await startModelEmulator([
      {
        response: {
          kind: "tool-calls",
          reasoningDetails: [{ type: "reasoning.encrypted", data: "R" }],
          calls: [{ id: "c1", name: "t", arguments: '{"a":1}', splitArgsAt: [3], extraContent: { google: { thought_signature: "S" } } }],
        },
      },
    ]);
    emulators.push(emulator);
    const [details, first, rest] = (await post(emulator, {})).slice(0, 3).map(choice);
    expect(details!.delta).toEqual({ reasoning_details: [{ type: "reasoning.encrypted", data: "R" }] });
    expect(first!.delta).toEqual({
      tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "t", arguments: '{"a' }, extra_content: { google: { thought_signature: "S" } } }],
    });
    expect(rest!.delta).toEqual({ tool_calls: [{ index: 0, function: { arguments: '":1}' } }] });
  });

  test("a chunk over the socket's high-water mark is still sent whole, then the rest (backpressure, not a closed client)", async () => {
    const big = "S".repeat(70_000);
    const emulator = await startModelEmulator([
      { response: { kind: "tool-calls", calls: [{ id: "c1", name: "t", arguments: "{}", extraContent: { google: { thought_signature: big } } }] } },
    ]);
    emulators.push(emulator);
    const frames = await post(emulator, {});
    expect(JSON.stringify(frames[0])).toContain(big);
    expect(frames.at(-1)).toBe("[DONE]");
  });

  test("a second request gets the next step and is recorded with its body", async () => {
    const emulator = await startModelEmulator([
      { response: { kind: "tool-calls", calls: [{ id: "call_1", name: "get_current_time", arguments: "{}" }] } },
      { response: { kind: "stream", chunks: ["done"] } },
    ]);
    emulators.push(emulator);

    await post(emulator, { step: 1 });
    const second = await post(emulator, { step: 2, messages: [{ role: "tool", tool_call_id: "call_1", content: "{}" }] });

    expect(choice(second[0]).delta).toEqual({ content: "done" });
    expect(emulator.requests.map((request) => request.body)).toEqual([
      { step: 1 },
      { step: 2, messages: [{ role: "tool", tool_call_id: "call_1", content: "{}" }] },
    ]);
  });
});
