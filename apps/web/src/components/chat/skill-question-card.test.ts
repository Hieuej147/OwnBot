import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SkillQuestion } from "@ownbot/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import SkillQuestionCard from "./skill-question-card";

const id = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const question: SkillQuestion = { id: id(1), kind: "create", status: "pending", createdAt: "2026-11-26T10:00:00.000Z",
  draft: { name: "weekly-report", description: "Prepare the weekly report", whenToUse: "On reporting day",
    steps: ['<img src="example" onerror="run()">'], checks: ["Verify dates"], askFirst: ["The period is missing"],
    source: { threadId: id(2), turnIds: [id(3)] } } };

function card(value = question, canSave = true) {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(SkillQuestionCard, { question: value, canSave, threadId: id(2) })));
}

test("renders the draft as text and only offers Save to a manager", () => {
  const rendered = card();
  expect(rendered).toContain("Save this skill?");
  expect(rendered).toContain(">Save</button>");
  expect(rendered).toContain("&lt;img");
  expect(rendered).not.toContain("<img");
  expect(card(question, false)).not.toContain(">Save</button>");
  expect(card(question, false)).toContain(">Dismiss</button>");
});

test("uses Update for revisions and removes both actions after saving", () => {
  const update: SkillQuestion = { ...question, kind: "update" };
  expect(card(update)).toContain(">Update</button>");
  const saved = card({ ...update, status: "saved" });
  expect(saved).toContain("Skill updated");
  expect(saved).not.toContain(">Update</button>");
  expect(saved).not.toContain(">Dismiss</button>");
});
