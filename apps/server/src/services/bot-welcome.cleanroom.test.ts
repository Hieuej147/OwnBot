import { expect, test } from "vitest";
import { ASK_USER_TOOL, CLAUDE_QUESTION_TOOL } from "@ownbot/contracts";
import { welcomePrompt } from "./bot-welcome.ts";

test("welcome sends the configured identity and selects the question tool for the runtime", () => {
  const bot = { name: "Harbor", description: "Summarizes tide observations" };
  const claude = welcomePrompt({ ...bot, runtimeKind: "cli", provider: "claude" });
  const cli = welcomePrompt({ ...bot, runtimeKind: "cli", provider: "codex" });
  const remote = welcomePrompt({ ...bot, runtimeKind: "agui_remote" });
  for (const prompt of [claude, cli]) {
    expect(prompt).toContain(bot.name);
    expect(prompt).toContain(bot.description);
  }
  expect(claude).toContain(CLAUDE_QUESTION_TOOL);
  expect(cli).toContain(ASK_USER_TOOL);
  // A remote agent has its own role. Its name travels in the run context.
  expect(remote).not.toContain(bot.description);
  expect(remote).not.toContain(CLAUDE_QUESTION_TOOL);
  expect(remote).not.toContain(ASK_USER_TOOL);
});
