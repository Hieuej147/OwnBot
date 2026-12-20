import * as fc from "fast-check";
import { describe, expect, test, vi } from "vitest";
import {
  ACTION_INTENTS,
  ATTACH_FILES_TOOL,
  DEFAULT_APPROVAL_PREFERENCES,
  DEFAULT_TEAM_APPROVAL_SETTINGS,
  INITIATOR_KINDS,
  defaultPolicy,
  POLICY_EFFECTS,
  RECALL_MEMORY_TOOL,
  UI_SHOW_TOOL,
  policyEffectRank,
  type Policy,
  type PolicyContext,
  type PolicyRule,
  type ReviewVerdict,
  type ToolPolicyMode,
} from "@ownbot/contracts";
import { decideAction, offeredToModel } from "./decide.ts";
import type { Reviewer } from "./review.ts";

const RUNS = 500;
const BOT = "bot-1";
const USER = "user-1";

const policy = defaultPolicy;

test("rich UI defaults to allow and honors ask rules and enforced Boundaries", async () => {
  const context = action({ tool: UI_SHOW_TOOL, intent: "read" });
  expect(offeredToModel(policy(), context, "rules")).toBe(true);
  expect(await decide(policy(), context, "rules")).toMatchObject({ decision: "allow", source: "default" });
  const personalRules = [rule("ask", { tools: [UI_SHOW_TOOL] })];
  expect(await decide(policy({ personalRules }), context, "rules")).toMatchObject({ decision: "ask" });
  const boundaries = { mode: "enforce" as const, rules: [{ id: "b", label: "Private chat only", expression: 'tool.name == "ui_show"' }] };
  expect(await decide(policy({ boundaries, personalRules }), context, "rules")).toMatchObject({ decision: "deny", source: "boundary" });
});

test("remote host writes ask by default and preserve explicit decisions", async () => {
  const context = action({ tool: "rename_thread", intent: "write" });
  const input = { context, args: {}, mode: "always_allow" as const, askForEffectsByDefault: true };
  expect(await decideAction({ ...input, policy: policy() })).toMatchObject({ decision: "ask", source: "default" });
  for (const effect of ["allow", "deny"] as const) {
    expect(await decideAction({ ...input, policy: policy({ personalRules: [rule(effect)] }) })).toMatchObject({ decision: effect });
  }
  expect(await decideAction({ ...input, policy: policy(), context: action({ tool: "get_current_time", intent: "read" }) }))
    .toMatchObject({ decision: "allow" });
});
test.each(["always_allow", "rules"] as const)("an unclassified provider tool asks by default in %s mode", async (mode) => {
  const context = action({ tool: "run_agent_tool", intent: "write" });
  expect(await decide(policy(), context, mode)).toMatchObject({ decision: "ask" });
  expect(await decide(policy({ personalRules: [rule("deny", { tools: ["run_agent_tool"] })] }), context, mode)).toMatchObject({ decision: "deny" });
});

test.each(["always_allow", "rules"] as const)("a saved provider tool rule is exact and still obeys boundaries in %s mode", async (mode) => {
  const providerTool = { provider: "opencode", providerTool: "webfetch" } as const;
  const saved = { ...rule("allow", { tools: ["run_agent_tool"], providerTool }), botId: BOT };
  const personalRules = [saved, rule("allow", { tools: ["run_agent_tool"] })];
  const context = action({ tool: "run_agent_tool", intent: "write", ...providerTool });
  expect(await decide(policy({ personalRules }), context, mode)).toMatchObject({
    decision: "allow", source: "rule", rule: { id: saved.id, label: saved.label },
  });
  for (const contextChange of [
    { providerTool: "other_tool" }, { provider: "claude" }, { botId: "other-bot" },
    { providerTool: undefined }, { provider: undefined },
  ] as const) {
    expect(await decide(policy({ personalRules }), { ...context, ...contextChange }, mode)).toMatchObject({ decision: "ask" });
  }
  const boundaries = { mode: "enforce" as const, rules: [
    { id: "b", label: "Block unclassified provider tools", expression: 'tool.name == "run_agent_tool"' },
  ] };
  expect(await decide(policy({ boundaries, personalRules }), context, mode)).toMatchObject({ decision: "deny", source: "boundary" });
  boundaries.rules[0]!.expression += ' && initiator.kind == "routine"';
  expect(await decide(policy({ boundaries, personalRules }), { ...context, initiator: "routine" }, mode))
    .toMatchObject({ decision: "deny", source: "boundary" });
});

test("session-only provider tools honor rules mode, deny rules and Boundaries", async () => {
  const context = action({ tool: "run_agent_tool", intent: "read", nativeProviderTool: "internal" });
  const preferences = { ...DEFAULT_APPROVAL_PREFERENCES, askBeforeChanges: true, autoReview: true };
  const reviewer = vi.fn();
  expect(await decide(policy({ preferences }), context, "always_allow", reviewer)).toMatchObject({
    decision: "allow", reason: "The tool only affects the provider's current session.",
  });
  expect(await decide(policy(), context, "rules")).toMatchObject({ decision: "deny" });
  for (const effect of ["allow", "ask", "deny"] as const) {
    const personalRules = [rule(effect, { tools: ["run_agent_tool"] })];
    expect(await decide(policy({ personalRules }), context, "rules")).toMatchObject({ decision: effect });
  }
  const boundaries = { mode: "enforce" as const, rules: [{ id: "b", label: "Provider tools", expression: 'true' }] };
  expect(await decide(policy({ boundaries }), context, "always_allow")).toMatchObject({ decision: "deny", source: "boundary" });
  expect(reviewer).not.toHaveBeenCalled();
});

test.each(["always_allow", "rules"] as const)("semantic recall asks before sending a query in %s mode", async (mode) => {
  const context = action({ tool: RECALL_MEMORY_TOOL, host: "embedding.example" });
  expect(offeredToModel(policy(), context, mode)).toBe(true);
  expect(await decide(policy(), context, mode)).toMatchObject({ decision: "ask" });
  for (const effect of ["allow", "deny"] as const) {
    const configured = policy({ personalRules: [rule(effect, { tools: [RECALL_MEMORY_TOOL] })] });
    expect(await decide(configured, context, mode)).toMatchObject({ decision: effect });
  }
});

test.each(["fetch_url", "web_search"])("native %s proceeds without a prompt and respects explicit web rules", async (tool) => {
  const context = action({ tool, nativeProviderTool: true, ...(tool === "fetch_url" ? { host: "example.com" } : {}) });
  const preferences = { ...DEFAULT_APPROVAL_PREFERENCES, askBeforeChanges: true, autoReview: true };
  const reviewer = vi.fn();
  for (const mode of ["always_allow", "rules"] as const) {
    expect(await decide(policy({ preferences }), context, mode, reviewer)).toMatchObject({ decision: "allow" });
    for (const effect of ["ask", "deny"] as const) {
      expect(await decide(policy({ preferences, personalRules: [rule(effect, { tools: [tool] })] }), context, mode, reviewer))
        .toMatchObject({ decision: effect });
    }
  }
  expect(reviewer).not.toHaveBeenCalled();
});

test.each(["always_allow", "rules"] as const)("a native file edit asks unless explicitly allowed in %s mode", async (mode) => {
  const context = action({ tool: "write_file", intent: "write", path: "src/app.ts", nativeProviderTool: true });
  expect(await decide(policy(), context, mode)).toMatchObject({ decision: "ask" });
  expect(await decide(policy({ personalRules: [rule("allow", { tools: ["write_file"] })] }), context, mode)).toMatchObject({ decision: "allow" });
});

test.each(["always_allow", "rules"] as const)("attaching files asks by default and checks every path against Boundaries in %s mode", async (mode) => {
  const context = action({ tool: ATTACH_FILES_TOOL, intent: "write" });
  const args = { paths: ["notes.txt", "/workspace/private/./draft.txt"] };
  expect(offeredToModel(policy(), context, mode)).toBe(true);
  expect(await decide(policy(), context, mode, undefined, args)).toMatchObject({ decision: "ask" });
  const personalRules = [rule("allow", { tools: [ATTACH_FILES_TOOL] })];
  expect(await decide(policy({ personalRules }), context, mode, undefined, args)).toMatchObject({ decision: "allow" });
  const boundaries = { mode: "enforce" as const, rules: [{ id: "b", label: "Private drafts", expression: 'file.path == "private/draft.txt"' }] };
  expect(await decide(policy({ personalRules, boundaries }), context, mode, undefined, args)).toMatchObject({ decision: "deny", source: "boundary" });
});

test("a structured provider command respects the sandbox command setting", async () => {
  const p = policy();
  const context = action({ tool: "run_agent_tool", intent: "write", command: '{"program":"printf"}' });
  expect(await decide({ ...p, preferences: { ...p.preferences, sandboxCommands: "never" } }, context))
    .toMatchObject({ decision: "deny", source: "sandbox_commands" });
});

test("browser transfers ask by default and every upload path goes through Boundaries", async () => {
  expect(await decide(policy(), action({ tool: "browser_navigate", intent: "fetch", host: "example.com" }), "always_allow"))
    .toMatchObject({ decision: "ask", source: "sandbox_commands" });
  const context = action({ tool: "browser_act", intent: "write" });
  const args = { actions: [{ kind: "upload", ref: "e1", paths: ["report.txt", "/workspace/private/./draft.txt"] }] };
  expect(await decide(policy(), context, "always_allow", undefined, args)).toMatchObject({ decision: "ask" });
  const boundaries = { mode: "enforce" as const, rules: [{ id: "b", label: "Private drafts", expression: 'file.path == "private/draft.txt"' }] };
  expect(await decide(policy({ boundaries }), context, "always_allow", undefined, args)).toMatchObject({ decision: "deny", source: "boundary" });
});

test("saved login fills use the owner's consent and ordinary browser actions use the command setting", async () => {
  const context = action({ tool: "browser_act", intent: "write" });
  const fill = { kind: "fill_secret", ref: "e1", secret: "example", field: "Password" };
  const click = { kind: "click", ref: "e2" };
  const p = policy({ preferences: { ...DEFAULT_APPROVAL_PREFERENCES, sandboxCommands: "never", askBeforeChanges: true } });
  expect(offeredToModel(p, context, "rules")).toBe(true);
  expect(await decide(p, context, "rules", undefined, { actions: [fill] })).toMatchObject({ decision: "allow", source: "default" });
  expect(await decide(p, context, "rules", undefined, { actions: [fill, click] })).toMatchObject({ decision: "deny", source: "sandbox_commands" });
  expect(await decide(policy(), context, "always_allow", undefined, { actions: [click] })).toMatchObject({ decision: "ask", source: "sandbox_commands" });
  expect(await decide(policy({ personalRules: [rule("deny", { tools: ["browser_act"] })] }), context, "rules", undefined, { actions: [fill] }))
    .toMatchObject({ decision: "deny", source: "rule" });
  expect(await decide(p, action({ tool: "computer_act", intent: "write" }))).toMatchObject({ decision: "deny", source: "sandbox_commands" });
});

function action(overrides: Partial<PolicyContext> = {}): PolicyContext {
  return { tool: "fetch_url", intent: "fetch", initiator: "person", botId: BOT, userId: USER, ...overrides };
}

let next = 0;
function rule(effect: string, match: unknown = {}, label = ""): PolicyRule {
  next += 1;
  return { id: `00000000-0000-4000-8000-${String(next).padStart(12, "0")}`, label: label || `${effect} ${next}`, botId: null, effect, match };
}

const decide = (p: Policy, context: PolicyContext = action(), mode: ToolPolicyMode = "always_allow", reviewer?: Reviewer, args: unknown = {}) =>
  decideAction({ policy: p, context, args, mode, ...(reviewer ? { reviewer } : {}) });

const verdict = (overrides: Partial<ReviewVerdict>): ReviewVerdict => ({ verdict: "proceed", preApproved: false, reason: "fine", safety: "none", failedClosed: false, ...overrides });

describe("decideAction — layers", () => {
  test("with nothing configured every action runs (always_allow) and is refused under rules", async () => {
    expect(await decide(policy())).toMatchObject({ decision: "allow", source: "default", rule: null });
    expect(await decide(policy(), action(), "rules")).toMatchObject({ decision: "deny", source: "default" });
  });

  test("a Boundaries rule refuses and names itself; Trial mode records it and goes on", async () => {
    const boundary = { id: "b1", label: "No shell", expression: 'tool.name == "run_command"' };
    const command = action({ tool: "run_command", intent: "write", command: "ls" });
    const enforced = await decide(policy({ boundaries: { mode: "enforce", rules: [boundary] }, preferences: { ...DEFAULT_APPROVAL_PREFERENCES, sandboxCommands: "allow" } }), command);
    expect(enforced).toMatchObject({ decision: "deny", source: "boundary", rule: { id: "b1", label: "No shell" }, trial: null });
    expect(enforced.reason).toContain('"No shell"');
    expect(enforced.reason).not.toContain("ls");
    const trial = await decide(policy({ boundaries: { mode: "trial", rules: [boundary] }, preferences: { ...DEFAULT_APPROVAL_PREFERENCES, sandboxCommands: "allow" } }), command);
    expect(trial).toMatchObject({ decision: "allow", source: "default", trial: { id: "b1", label: "No shell" } });
  });

  test("a broken Boundaries rule (throws, or answers a value) refuses every action", async () => {
    for (const expression of ['"Submit order"', "nope.field == 1", 'matches(command, "(")']) {
      const decision = await decide(policy({ boundaries: { mode: "enforce", rules: [{ id: "b", label: "typo", expression }] } }));
      expect(decision).toMatchObject({ decision: "deny", source: "boundary" });
      expect(decision.reason).toContain("broken");
    }
  });

  test("Boundaries fields are always present: a page rule answers false for a command", async () => {
    const p = policy({ boundaries: { mode: "enforce", rules: [{ id: "b", label: "x", expression: 'page.host == "x.com"' }] }, preferences: { ...DEFAULT_APPROVAL_PREFERENCES, sandboxCommands: "allow" } });
    expect(await decide(p, action({ tool: "run_command", intent: "write", command: "ls" }))).toMatchObject({ decision: "allow" });
    expect(await decide(p, action({ host: "x.com" }))).toMatchObject({ decision: "deny", source: "boundary" });
  });

  test("contains() and matches() ignore case; file fields are split from the path", async () => {
    const rules = [
      { id: "b1", label: "rm", expression: 'contains(command, "rm -rf")' },
      { id: "b2", label: "env", expression: 'file.extension == "env" || file.name == ".env"' },
    ];
    const p = policy({ boundaries: { mode: "enforce", rules }, preferences: { ...DEFAULT_APPROVAL_PREFERENCES, sandboxCommands: "allow" } });
    expect(await decide(p, action({ tool: "run_command", intent: "write", command: "RM -RF /" }))).toMatchObject({ source: "boundary", rule: { id: "b1" } });
    expect(await decide(p, action({ tool: "write_file", intent: "write", path: "app/.env" }))).toMatchObject({ source: "boundary", rule: { id: "b2" } });
    expect(await decide(p, action({ tool: "write_file", intent: "write", path: "app/prod.ENV" }))).toMatchObject({ source: "boundary", rule: { id: "b2" } });
    expect(await decide(p, action({ tool: "write_file", intent: "write", path: "app/env.md" }))).toMatchObject({ decision: "allow" });
  });

  test("safety requirements hand off actions that reach outside, before any rule; never a read or an internal action", async () => {
    const allowAll = policy({ teamRules: [rule("allow")] });
    expect(await decide(allowAll, action({ host: "bank.example" }), "always_allow", undefined, { form: "transfer money" }))
      .toMatchObject({ decision: "hand_off", source: "safety" });
    expect(await decide(allowAll, action({ server: "github", tool: "github_change_password", intent: "write" })))
      .toMatchObject({ decision: "hand_off", source: "safety" });
    expect(await decide(allowAll, action({ host: "bank.example", intent: "read" }), "always_allow", undefined, { q: "password" }))
      .toMatchObject({ decision: "allow" });
    expect(await decide(allowAll, action({ tool: "send_message", intent: "write" }), "always_allow", undefined, { text: "the billing password" }))
      .toMatchObject({ decision: "allow" });
  });

  test("the strictest rule wins across team and personal rules; a tie goes to the team", async () => {
    const team = rule("ask", { tools: ["fetch_url"] }, "team ask");
    const personalAllow = rule("allow", { tools: ["fetch_url"] });
    expect(await decide(policy({ teamRules: [team], personalRules: [personalAllow] }))).toMatchObject({ decision: "ask", source: "team_rule", rule: { label: "team ask" } });
    const personalDeny = rule("deny", { tools: ["fetch_url"] }, "mine");
    expect(await decide(policy({ teamRules: [team], personalRules: [personalDeny] }))).toMatchObject({ decision: "deny", source: "rule", rule: { label: "mine" } });
    const personalAsk = rule("ask", { tools: ["fetch_url"] });
    expect(await decide(policy({ teamRules: [team], personalRules: [personalAsk] }))).toMatchObject({ source: "team_rule" });
  });

  test("personal rules are ignored while members may not set rules", async () => {
    const p = policy({ personalRules: [rule("deny")], team: { ...DEFAULT_TEAM_APPROVAL_SETTINGS, memberRules: false } });
    expect(await decide(p)).toMatchObject({ decision: "allow", source: "default" });
  });

  test("hand_off and deny rules decide without asking the reviewer", async () => {
    const reviewer = vi.fn<Reviewer>();
    const prefs = { ...DEFAULT_APPROVAL_PREFERENCES, autoReview: true };
    expect(await decide(policy({ personalRules: [rule("hand_off")], preferences: prefs }), action(), "always_allow", reviewer)).toMatchObject({ decision: "hand_off", source: "rule" });
    expect(await decide(policy({ personalRules: [rule("deny")], preferences: prefs }), action(), "always_allow", reviewer)).toMatchObject({ decision: "deny", source: "rule" });
    expect(reviewer).not.toHaveBeenCalled();
  });

  test("enforces workspace boundaries on each document opened by the desktop", async () => {
    const boundary = { id: "private-documents", label: "Private documents", expression: 'file.path == "private/plan.docx"' };
    const p = policy({ boundaries: { mode: "enforce", rules: [boundary] }, preferences: {
      ...DEFAULT_APPROVAL_PREFERENCES, sandboxCommands: "allow",
    } });
    const decision = await decideAction({
      policy: p, context: action({ tool: "computer_act", intent: "write" }), mode: "always_allow",
      args: { actions: [
        { kind: "open_app", app: "editor", path: "public.txt" },
        { kind: "open_app", app: "writer", path: "/workspace/./private/plan.docx" },
      ] },
    });
    expect(decision).toMatchObject({ decision: "deny", source: "boundary", rule: { id: boundary.id } });
  });

  test("commands on the bot's computer follow preferences, team caps and stricter rules", async () => {
    const command = action({ tool: "run_command", intent: "write", command: "ls" });
    const prefs = (sandboxCommands: "allow" | "ask" | "never") => ({ ...DEFAULT_APPROVAL_PREFERENCES, sandboxCommands });
    expect(await decide(policy({ preferences: prefs("never"), personalRules: [rule("allow")] }), command)).toMatchObject({ decision: "deny", source: "sandbox_commands" });
    expect(await decide(policy({ preferences: prefs("ask"), personalRules: [rule("hand_off")] }), command)).toMatchObject({ decision: "hand_off", source: "rule" });
    expect(await decide(policy({ preferences: prefs("allow") }), command)).toMatchObject({ decision: "allow" });
    expect(await decide(policy({ preferences: prefs("allow"), team: { ...DEFAULT_TEAM_APPROVAL_SETTINGS, sandboxCommandsCap: "ask" } }), command)).toMatchObject({ decision: "ask", source: "sandbox_commands" });
    expect(await decide(policy({ preferences: prefs("allow"), team: { ...DEFAULT_TEAM_APPROVAL_SETTINGS, sandboxCommandsCap: "never" } }), command)).toMatchObject({ decision: "deny" });
  });

  describe("a personal command allow for one bot", () => {
    const command = action({ tool: "run_command", intent: "write", command: "ls" });
    const allow = { ...rule("allow", { tools: ["run_command"] }), botId: BOT };

    test("overrides the personal Ask preference and names the bot's rule", async () => {
      expect(await decide(policy({ personalRules: [allow] }), command)).toMatchObject({
        decision: "allow", source: "rule", rule: { id: allow.id, label: allow.label },
      });
    });

    test("still overrides personal Ask when a team or all-bots allow also matches", async () => {
      const globalAllow = { ...allow, id: "00000000-0000-4000-8000-000000000000", botId: null };
      for (const teamRules of [[], [{ ...allow, id: "team-allow" }]]) {
        expect(await decide(policy({ teamRules, personalRules: [globalAllow, allow] }), command)).toMatchObject({
          decision: "allow", source: "rule", rule: { id: allow.id },
        });
      }
    });

    test.each([
      ["an all-bots allow", { personalRules: [{ ...allow, botId: null }] }],
      ["a team allow", { teamRules: [allow] }],
      ["an allow for another bot", { personalRules: [{ ...allow, botId: "bot-2" }] }],
      ["personal rules disabled", { personalRules: [allow], team: { ...DEFAULT_TEAM_APPROVAL_SETTINGS, memberRules: false } }],
      ["a matching Ask rule", { personalRules: [allow, rule("ask", { tools: ["run_command"] })] }],
    ] as const)("keeps the sandbox prompt with %s", async (_description, overrides) => {
      expect(await decide(policy(overrides), command)).toMatchObject({ decision: "ask", source: "sandbox_commands" });
    });

    test.each([["ask", "ask"], ["never", "deny"]] as const)("honors a team cap of %s", async (sandboxCommandsCap, decision) => {
      const team = { ...DEFAULT_TEAM_APPROVAL_SETTINGS, sandboxCommandsCap };
      expect(await decide(policy({ team, personalRules: [allow] }), command)).toMatchObject({ decision, source: "sandbox_commands" });
    });

    test("honors the personal Never preference", async () => {
      const preferences = { ...DEFAULT_APPROVAL_PREFERENCES, sandboxCommands: "never" as const };
      expect(await decide(policy({ preferences, personalRules: [allow] }), command)).toMatchObject({ decision: "deny", source: "sandbox_commands" });
    });

    test("honors an enforced Boundary", async () => {
      const boundary = { id: "b1", label: "No shell", expression: 'tool.name == "run_command"' };
      const p = policy({ personalRules: [allow], boundaries: { mode: "enforce", rules: [boundary] } });
      expect(await decide(p, command)).toMatchObject({ decision: "deny", source: "boundary", rule: { id: boundary.id } });
    });

    test("honors a required review", async () => {
      const team = { ...DEFAULT_TEAM_APPROVAL_SETTINGS, requireAutoReview: true };
      const reviewer = async () => verdict({ verdict: "needs_approval" });
      expect(await decide(policy({ team, personalRules: [allow] }), command, "always_allow", reviewer)).toMatchObject({
        decision: "ask", source: "auto_review", rule: { id: allow.id },
      });
    });
  });

  test("auto-review asks or hands off by verdict, reviews no read, and fails closed without a reviewer", async () => {
    const prefs = { ...DEFAULT_APPROVAL_PREFERENCES, autoReview: true };
    const p = policy({ preferences: prefs });
    expect(await decide(p, action(), "always_allow", async () => verdict({ verdict: "needs_approval", reason: "beyond the request" })))
      .toMatchObject({ decision: "ask", source: "auto_review", reason: "beyond the request" });
    expect(await decide(p, action(), "always_allow", async () => verdict({ verdict: "hand_off" }))).toMatchObject({ decision: "hand_off", source: "auto_review" });
    expect(await decide(p, action(), "always_allow", async () => verdict({}))).toMatchObject({ decision: "allow", source: "auto_review" });
    expect(await decide(p, action())).toMatchObject({ decision: "ask", source: "auto_review", review: { failedClosed: true } });
    const reviewer = vi.fn<Reviewer>();
    expect(await decide(p, action({ intent: "read" }), "always_allow", reviewer)).toMatchObject({ decision: "allow", source: "default" });
    expect(reviewer).not.toHaveBeenCalled();
    const required = policy({ team: { ...DEFAULT_TEAM_APPROVAL_SETTINGS, requireAutoReview: true } });
    expect(await decide(required, action(), "always_allow", async () => verdict({ verdict: "needs_approval" }))).toMatchObject({ source: "auto_review", decision: "ask" });
  });

  test("the reviewer's safety category hands off an action that reaches outside, unless it failed", async () => {
    const p = policy({ preferences: { ...DEFAULT_APPROVAL_PREFERENCES, autoReview: true } });
    expect(await decide(p, action({ host: "shop.example" }), "always_allow", async () => verdict({ safety: "payments" }))).toMatchObject({ decision: "hand_off", source: "safety" });
    expect(await decide(p, action({ tool: "write_file", intent: "write" }), "always_allow", async () => verdict({ safety: "payments" }))).toMatchObject({ decision: "allow" });
  });

  test("a pre_approved rule allows only what the person asked for in this run", async () => {
    const p = policy({ personalRules: [rule("pre_approved", { tools: ["fetch_url"] })] });
    expect(await decide(p, action(), "always_allow", async () => verdict({ preApproved: true }))).toMatchObject({ decision: "allow", source: "rule" });
    expect(await decide(p, action(), "always_allow", async () => verdict({ preApproved: false }))).toMatchObject({ decision: "ask", source: "rule" });
    expect(await decide(p, action())).toMatchObject({ decision: "ask", source: "rule" });
  });

  test("ask before making changes asks for what is not a read, unless a rule allows it", async () => {
    const prefs = { ...DEFAULT_APPROVAL_PREFERENCES, askBeforeChanges: true };
    expect(await decide(policy({ preferences: prefs }))).toMatchObject({ decision: "ask", source: "ask_before_changes" });
    expect(await decide(policy({ preferences: prefs }), action({ intent: "read" }))).toMatchObject({ decision: "allow" });
    expect(await decide(policy({ preferences: prefs, personalRules: [rule("allow", { tools: ["fetch_url"] })] }))).toMatchObject({ decision: "allow", source: "rule" });
  });

  test("broken approval rules fail closed and are reported", async () => {
    const brokenAllow = rule("allow", { tools: [] });
    const brokenAsk = rule("ask", { paths: ["/etc"] });
    const unknown = rule("permit", { tools: ["fetch_url"] });
    const decision = await decide(policy({ personalRules: [brokenAllow, brokenAsk] }));
    expect(decision).toMatchObject({ decision: "ask", source: "rule", rule: { id: brokenAsk.id } });
    expect(decision.invalidRuleIds).toEqual([brokenAllow.id, brokenAsk.id].sort());
    expect(await decide(policy({ personalRules: [unknown] }), action({ tool: "other" }))).toMatchObject({ decision: "deny", rule: { id: unknown.id } });
  });
});

describe("decideAction — properties", () => {
  const tool = fc.constantFrom("fetch_url", "write_file", "search", "x");
  const context: fc.Arbitrary<PolicyContext> = fc.record({
    tool, intent: fc.constantFrom(...ACTION_INTENTS), initiator: fc.constantFrom(...INITIATOR_KINDS), botId: fc.constant(BOT), userId: fc.constant(USER),
  });
  const match = fc.oneof(
    fc.record({ tools: fc.uniqueArray(tool, { minLength: 1 }), intents: fc.uniqueArray(fc.constantFrom(...ACTION_INTENTS), { minLength: 1 }) }, { requiredKeys: [] }),
    fc.constantFrom<unknown>(null, { tools: [] }, { extra: true }),
  );
  const anyRule = fc.record({ effect: fc.oneof(fc.constantFrom(...POLICY_EFFECTS), fc.constantFrom("permit", "")), match })
    .map(({ effect, match: m }) => rule(effect, m));
  const rules = fc.array(anyRule, { maxLength: 6 });
  const proceed: Reviewer = async () => verdict({ preApproved: true });

  test("property: rule order never changes the decision", async () => {
    await fc.assert(fc.asyncProperty(rules, rules, context, async (team, personal, ctx) => {
      const forward = await decide(policy({ teamRules: team, personalRules: personal }), ctx, "always_allow", proceed);
      const reversed = await decide(policy({ teamRules: [...team].reverse(), personalRules: [...personal].reverse() }), ctx, "always_allow", proceed);
      expect(reversed).toEqual(forward);
    }), { numRuns: RUNS });
  });

  test("property: adding a rule never makes a decision more permissive (always_allow default)", async () => {
    const strictness = ["allow", "ask", "hand_off", "deny"] as const;
    await fc.assert(fc.asyncProperty(rules, anyRule, context, async (personal, extra, ctx) => {
      const before = await decide(policy({ personalRules: personal }), ctx, "always_allow", proceed);
      const after = await decide(policy({ personalRules: [...personal, extra] }), ctx, "always_allow", proceed);
      expect(strictness.indexOf(after.decision)).toBeGreaterThanOrEqual(strictness.indexOf(before.decision));
    }), { numRuns: RUNS });
  });

  test("property: a broken rule never allows; allow comes only from a valid matching allow or the default", async () => {
    await fc.assert(fc.asyncProperty(rules, context, async (personal, ctx) => {
      const decision = await decide(policy({ personalRules: personal }), ctx, "rules", proceed);
      if (decision.decision !== "allow") return;
      expect(decision.source).toBe("rule");
      const winner = personal.find((r) => r.id === decision.rule?.id)!;
      expect(["allow", "pre_approved"]).toContain(winner.effect);
      expect(decision.invalidRuleIds).not.toContain(winner.id);
    }), { numRuns: RUNS });
  });

  test("property: a team rule at least as strict as every personal rule always decides", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom(...POLICY_EFFECTS), rules, context, async (effect, personal, ctx) => {
      const valid = personal.filter((r) => (POLICY_EFFECTS as readonly string[]).includes(r.effect) && r.match !== null && typeof r.match === "object" && !("extra" in (r.match as object)) && !(Array.isArray((r.match as { tools?: unknown[] }).tools) && (r.match as { tools: unknown[] }).tools.length === 0));
      if (valid.some((r) => policyEffectRank(r.effect as never) > policyEffectRank(effect)) || valid.length !== personal.length) return;
      const team = rule(effect);
      const decision = await decide(policy({ teamRules: [team], personalRules: personal }), ctx, "always_allow", proceed);
      expect(decision.rule?.id).toBe(team.id);
    }), { numRuns: RUNS });
  });

  test("property: an enforced Boundaries rule that matches always refuses", async () => {
    await fc.assert(fc.asyncProperty(rules, context, async (personal, ctx) => {
      const p = policy({ personalRules: personal, boundaries: { mode: "enforce", rules: [{ id: "b", label: "all", expression: "true" }] } });
      expect(await decide(p, ctx, "always_allow", proceed)).toMatchObject({ decision: "deny", source: "boundary" });
    }), { numRuns: RUNS });
  });
});

describe("offeredToModel", () => {
  test("hides a tool only when no argument could let it run", () => {
    const fetch = action();
    expect(offeredToModel(policy(), fetch, "always_allow")).toBe(true);
    expect(offeredToModel(policy(), fetch, "rules")).toBe(false);
    expect(offeredToModel(policy({ personalRules: [rule("ask", { tools: ["fetch_url"] })] }), fetch, "rules")).toBe(true);
    expect(offeredToModel(policy({ personalRules: [rule("deny", { tools: ["fetch_url"] })] }), fetch, "always_allow")).toBe(false);
    expect(offeredToModel(policy({ preferences: { ...DEFAULT_APPROVAL_PREFERENCES, sandboxCommands: "never" } }), action({ tool: "run_command", intent: "write" }), "always_allow")).toBe(false);
    expect(offeredToModel(policy({ boundaries: { mode: "enforce", rules: [{ id: "b", label: "x", expression: "true" }] } }), fetch, "always_allow")).toBe(true);
  });

  test("offered exactly when decideAction could let it run, commands on the bot's computer included", async () => {
    const command = action({ tool: "run_command", intent: "write" });
    const settings = (sandboxCommands: "allow" | "ask" | "never") => ({ ...DEFAULT_APPROVAL_PREFERENCES, sandboxCommands });
    for (const mode of ["rules", "always_allow"] as const) {
      for (const sandboxCommands of ["allow", "ask", "never"] as const) {
        for (const personalRules of [[], [rule("deny", { tools: ["run_command"] })], [rule("allow", { tools: ["run_command"] })]]) {
          const at = policy({ personalRules, preferences: settings(sandboxCommands) });
          const decided = await decideAction({ policy: at, context: command, args: { command: "ls" }, mode });
          expect(offeredToModel(at, command, mode), `${mode} ${sandboxCommands} ${personalRules.length}`).toBe(decided.decision !== "deny");
        }
      }
    }
  });
});
