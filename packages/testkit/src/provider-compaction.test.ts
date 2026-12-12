import { expect, test } from "vitest";
import { contextCompacted, contextUsage, type ProviderEvent, type ProviderSession } from "@ownbot/adapter-kit";
import { PROVIDER_SESSIONS } from "@ownbot/adapters";
import { ProviderIdSchema, providerCompaction } from "@ownbot/contracts";
import { fakeClaude } from "./fixtures/provider-fakes/claude.mjs";
import { fakeCodexAppServer } from "./fixtures/provider-fakes/codex.mjs";
import { fakeProviderCli, localLaunch, memoryProviderProcess, recordingTools } from "./provider-fakes.ts";

const signal = new AbortController().signal;
const tools = recordingTools();

async function collect(session: ProviderSession, operation: AsyncIterable<ProviderEvent>) {
  const events: ProviderEvent[] = [];
  for await (const event of operation) {
    events.push(event);
    if (event.type === "permission") await session.answerPermission(event.request.requestId, false);
  }
  return events;
}

test("every provider declares a compaction mode consistent with its registered adapter", () => {
  const native = ["claude", "codex", "pi", "inception", "deepseek", "openrouter", "muse"];
  for (const provider of ProviderIdSchema.options) {
    const expected = native.includes(provider) ? "native" : provider === "acp" ? "none" : "rotate";
    expect(providerCompaction(provider)).toBe(expected);
    expect(PROVIDER_SESSIONS[provider] !== undefined).toBe(expected !== "none");
  }
  expect(providerCompaction(null)).toBe("none");
});

test("context token counts must be finite, with a positive window", () => {
  for (const used of [NaN, Infinity, -1, "85", null]) expect(contextUsage(used, 100)).toBeUndefined();
  for (const window of [NaN, Infinity, -1, 0, "100", null]) expect(contextUsage(0, window)).toBeUndefined();
  expect(contextUsage(0, 100)).toEqual({ type: "context_usage", usedTokens: 0, contextWindow: 100 });
  expect(contextCompacted("arbitrary", Infinity, -1)).toEqual({ type: "compacted", trigger: "unknown" });
});

test.each(["fallback", "manual"] as const)("Claude normalizes context for %s", async (scenario) => {
  const log: Array<Record<string, unknown>> = [];
  const session = await PROVIDER_SESSIONS.claude!({
    launch: async (args) => memoryProviderProcess((send) => fakeClaude(send, (record) => log.push(record), args)),
    tools, sessionId: "fake-claude-session", signal,
  });
  try {
    const operation = scenario === "manual" ? session.compact!(signal) : session.turn({ text: "context fallback", signal });
    const events = await collect(session, operation);
    expect(log).toContainEqual({ contextUsageDetail: "summary" });
    if (scenario === "manual") {
      expect(events.filter(({ type }) => type === "compacted")).toEqual([
        { type: "compacted", trigger: "manual", beforeTokens: 85, afterTokens: 18 },
      ]);
    }
    expect(events.slice(-2)).toEqual([
      { type: "context_usage", usedTokens: scenario === "manual" ? 20 : 34, contextWindow: 100 },
      { type: "done" },
    ]);
  } finally { await session.close(); }
});

test("Codex waits for the compaction turn and deduplicates modern and deprecated notices", async () => {
  const session = await PROVIDER_SESSIONS.codex!({
    launch: async () => memoryProviderProcess((send) => fakeCodexAppServer((message) => send({ ...message }), () => {})),
    tools, signal,
  });
  try {
    const events = await collect(session, session.compact!(signal));
    expect(events.filter(({ type }) => type === "compacted" || type === "context_usage" || type === "done")).toEqual([
      { type: "compacted", trigger: "manual" },
      { type: "context_usage", usedTokens: 25, contextWindow: 100 },
      { type: "done" },
    ]);
  } finally { await session.close(); }
});

test.each([
  { provider: "pi", before: 55, autoBefore: 95, after: undefined, autoAfter: undefined, used: 20 },
  { provider: "muse", before: 46, autoBefore: 80, after: 20, autoAfter: 45, used: 21 },
] as const)("$provider normalizes native compaction and measures occupancy after it", async (fixture) => {
  const session = await PROVIDER_SESSIONS[fixture.provider]!({
    launch: localLaunch(fakeProviderCli(fixture.provider), ""),
    tools, noTools: true, signal,
  });
  try {
    const auto = await collect(session, session.turn({ text: "automatic compaction", signal }));
    expect(auto.filter(({ type }) => type === "compacted")).toEqual([
      { type: "compacted", trigger: "auto", beforeTokens: fixture.autoBefore, afterTokens: fixture.autoAfter },
    ]);
    const events = await collect(session, session.compact!(signal));
    expect(events).toEqual([
      { type: "compacted", trigger: "manual", beforeTokens: fixture.before, afterTokens: fixture.after },
      { type: "context_usage", usedTokens: fixture.used, contextWindow: 100 },
      { type: "done" },
    ]);
  } finally { await session.close(); }
});

test("Muse reads context after manual compaction when the occupancy is only available in the snapshot", async () => {
  const session = await PROVIDER_SESSIONS.muse!({ launch: localLaunch(fakeProviderCli("muse"), ""), tools, noTools: true, signal });
  try {
    await collect(session, session.turn({ text: "context sample in snapshot", signal }));
    expect(await collect(session, session.compact!(signal))).toEqual([
      { type: "compacted", trigger: "manual", beforeTokens: 46, afterTokens: 20 },
      { type: "context_usage", usedTokens: 21, contextWindow: 100 },
      { type: "done" },
    ]);
  } finally { await session.close(); }
});
