import { query } from "@anthropic-ai/claude-agent-sdk";
import { CLAUDE_SKILLS_PATH, type ProviderStart } from "@ownbot/adapter-kit";
import { expect, test, vi } from "vitest";
import { claudeSession } from "./claude.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: vi.fn(() => ({ async *[Symbol.asyncIterator]() {} })),
}));

test("Claude emits rich tool argument chunks with the tool use id", async () => {
  const signal = new AbortController().signal;
  vi.mocked(query).mockImplementationOnce(() => (async function* () {
    for (const event of [
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "use-1", name: "mcp__ownbot__ui_show", input: {} } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"template":"stats"' } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '}' } },
      { type: "content_block_stop", index: 2 },
    ]) yield { type: "stream_event", parent_tool_use_id: null, event } as SDKMessage;
  })() as ReturnType<typeof query>);
  const session = await claudeSession({
    launch: vi.fn(), tools: { list: [{ name: "ui_show", description: "", inputSchema: {} }],
      call: vi.fn(), mcp: { token: "unused", request: vi.fn() } }, signal,
  });
  try {
    const frames = [];
    for await (const event of session.turn({ text: "Show stats", signal })) frames.push(event);
    expect(frames).toMatchObject([
      { type: "tool-arguments", callKey: "use-1", tool: "ui_show", delta: "" },
      { type: "tool-arguments", callKey: "use-1", tool: "ui_show", delta: '{"template":"stats"' },
      { type: "tool-arguments", callKey: "use-1", tool: "ui_show", delta: "}" },
    ]);
  } finally {
    await session.close();
  }
});

const cases = [
  { scenario: "enabled skills", pluginSkillSlugs: ["change-review", "compare-sources"], noTools: false, expected: ["ownbot:change-review", "ownbot:compare-sources"] },
  { scenario: "no enabled skills", pluginSkillSlugs: [], noTools: false, expected: [] },
  { scenario: "no supplied skill catalog", pluginSkillSlugs: undefined, noTools: false, expected: [] },
  { scenario: "tools disabled", pluginSkillSlugs: ["change-review"], noTools: true, expected: [] },
] satisfies Array<Pick<ProviderStart, "pluginSkillSlugs" | "noTools"> & { scenario: string; expected: string[] }>;

test.each(cases)("Claude supplies an explicit SDK skill allowlist with $scenario", async ({ pluginSkillSlugs, noTools, expected }) => {
  const signal = new AbortController().signal;
  const session = await claudeSession({
    launch: vi.fn(), tools: { list: [], call: vi.fn(), mcp: { token: "unused", request: vi.fn() } },
    pluginSkillSlugs, noTools, signal,
  });
  try {
    await session.turn({ text: "hello", signal })[Symbol.asyncIterator]().next();
  } finally {
    await session.close();
  }
  const options = vi.mocked(query).mock.lastCall?.[0].options;
  expect(options?.skills).toEqual(expected);
  expect(options?.plugins).toEqual(expected.length ? [{ type: "local", path: CLAUDE_SKILLS_PATH }] : undefined);
  if (noTools) expect(options?.tools).toEqual([]);
  else expect(options?.hooks?.PreToolUse).toHaveLength(1);
});
