import { expect, test } from "vitest";
import { ASK_USER_TOOL, CLAUDE_QUESTION_TOOL } from "@ownbot/contracts";
import { welcomePrompt } from "./bot-welcome.ts";

test.each([["claude", CLAUDE_QUESTION_TOOL, ASK_USER_TOOL], ["codex", ASK_USER_TOOL, CLAUDE_QUESTION_TOOL]] as const)(
  "a %s bot's welcome asks one question with %s and waits for the answer",
  (provider, tool, otherTool) => {
    const prompt = welcomePrompt({ name: "Writer", description: "  Drafts text  ", runtimeKind: "cli", provider });
    expect(prompt).toContain("Writer");
    expect(prompt).toContain("Drafts text");
    expect(prompt).not.toContain("  Drafts text");
    expect(prompt).toContain(tool);
    expect(prompt).not.toContain(otherTool);
    expect(prompt).toMatch(/\bone\b/i);
    expect(prompt).toMatch(/\bthree\b/i);
    expect(prompt).toMatch(/wait/i);
  },
);

test("a remote bot's welcome is a greeting without standing role text or tools", () => {
  const prompt = welcomePrompt({ name: "Remote", description: "Private description", runtimeKind: "agui_remote" });
  expect(prompt).not.toContain("Private description");
  expect(prompt).not.toContain(ASK_USER_TOOL);
  expect(prompt).not.toContain(CLAUDE_QUESTION_TOOL);
  expect(prompt).toMatch(/without calling tools/i);
  expect(prompt).not.toContain("Role:");
});
