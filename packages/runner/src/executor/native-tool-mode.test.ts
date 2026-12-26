import {
  defaultPolicy, defaultProviderNativeToolMode, ProviderIdSchema, type Policy, type ProviderNativeToolMode,
} from "@ownbot/contracts";
import { expect, test } from "vitest";
import { nativeToolModeForRun } from "./native-tool-mode.ts";

const baseline = defaultPolicy({ preferences: { sandboxCommands: "allow", askBeforeChanges: false, autoReview: false } });
const scope = { provider: "codex", initiator: "person", mode: "always_allow" } as const;
const boundary = { id: "boundary", label: "Files", expression: 'file.path == "report.txt"' };
const ask = { id: "ask", botId: null, label: "Shell", effect: "ask", match: { tools: ["run_command"] } };

test("Claude defaults to native tools and every other provider defaults to OwnBot tools", () => {
  for (const provider of ProviderIdSchema.options) {
    expect(defaultProviderNativeToolMode(provider)).toBe(provider === "claude" ? "native_on" : "ownbot_only");
  }
});

test.each<{ name: string; configured?: ProviderNativeToolMode; policy?: Partial<Policy>; expected: ProviderNativeToolMode }>([
  { name: "explicit Codex opt-in", expected: "native_on" },
  { name: "owner disabled native tools", configured: "ownbot_only", expected: "ownbot_only" },
  { name: "enforced boundary", policy: { boundaries: { mode: "enforce", rules: [boundary] } }, expected: "ownbot_only" },
  { name: "trial boundary", policy: { boundaries: { mode: "trial", rules: [boundary] } }, expected: "native_on" },
  { name: "team approval", policy: { teamRules: [ask] }, expected: "ownbot_only" },
  { name: "personal approval", policy: { personalRules: [ask] }, expected: "ownbot_only" },
  { name: "approval for another initiator", policy: { teamRules: [{ ...ask, match: { initiators: ["routine"] } }] }, expected: "native_on" },
  { name: "approval for a host-only tool", policy: { teamRules: [{ ...ask, match: { tools: ["rename_thread"] } }] }, expected: "native_on" },
  { name: "command preference", policy: { preferences: { ...baseline.preferences, sandboxCommands: "ask" } }, expected: "ownbot_only" },
])("$name selects $expected", ({ configured = "native_on", policy, expected }) => {
  expect(nativeToolModeForRun(configured, { ...baseline, ...policy }, scope)).toBe(expected);
});

test("Claude keeps native tools under per-call rules because its hook governs each call", () => {
  const claude = { ...scope, provider: "claude" } as const;
  expect(nativeToolModeForRun("native_on", { ...baseline, teamRules: [ask] }, claude)).toBe("native_on");
  expect(nativeToolModeForRun("native_on", baseline, { ...claude, mode: "rules" })).toBe("native_on");
  expect(nativeToolModeForRun("ownbot_only", baseline, claude)).toBe("ownbot_only");
});
