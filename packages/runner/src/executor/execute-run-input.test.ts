import { expect, test } from "vitest";
import type { ExecuteRunInput } from "./run-executor.ts";

type RunBot = ExecuteRunInput["bot"];
const base = { id: "bot", instructions: "", modelId: null, runtimeKind: "cli", runtimeEndpointUrl: null } as const;

// Checked by the typecheck gate: a run's bot without its reasoning settings does not compile, so a
// caller can never fall back to showing reasoning by omission.
test("a run's bot must name its reasoning settings", () => {
  // @ts-expect-error reasoningDisplay and thinkingLevel are required
  const missing: RunBot = { ...base };
  // @ts-expect-error thinkingLevel is required too (null: the provider default)
  const displayOnly: RunBot = { ...base, reasoningDisplay: "on" };
  const complete: RunBot = { ...base, reasoningDisplay: "off", thinkingLevel: null };
  expect([missing, displayOnly, complete].map((bot) => bot.reasoningDisplay)).toEqual([undefined, "on", "off"]);
});
