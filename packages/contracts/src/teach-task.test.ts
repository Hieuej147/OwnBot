import { expect, test } from "vitest";
import { DraftSkillSchema, LearnedSkillDraftSchema, SkillProcedureSchema } from "./skill-learning.ts";
import { draftSkillBody } from "./teach-task.ts";

const fields = { name: "export-csv", description: "Export data", whenToUse: "On request", steps: ["Click Export"], checks: [], askFirst: [] };

test("accepts the minimal shared draft and rejects permissions, unsupported sources, and empty steps", () => {
  const learnedSource = { threadId: crypto.randomUUID(), turnIds: [crypto.randomUUID()] };
  for (const source of ["teach_task", learnedSource]) expect(DraftSkillSchema.parse({ ...fields, source })).toEqual({ ...fields, source });
  expect(LearnedSkillDraftSchema.parse({ ...fields, source: learnedSource })).toEqual({ ...fields, source: learnedSource });
  expect(LearnedSkillDraftSchema.safeParse({ ...fields, source: "teach_task" }).success).toBe(false);
  for (const input of [
    { ...fields, source: "injected" }, { ...fields, source: "teach_task", tools: ["shell"] }, { ...fields, source: "teach_task", steps: [] },
  ]) expect(DraftSkillSchema.safeParse(input).success).toBe(false);
  expect(SkillProcedureSchema.safeParse({ ...fields, description: "---\nsecret: unsafe" }).success).toBe(false);
  expect(SkillProcedureSchema.safeParse({ ...fields, steps: Array(12).fill("x".repeat(360)), checks: Array(12).fill("x".repeat(360)) }).success).toBe(false);
  expect(draftSkillBody(fields)).toContain("## Steps\n\n1. Click Export");
});
