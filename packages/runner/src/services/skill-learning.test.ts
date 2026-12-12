import { beforeEach, expect, test, vi } from "vitest";
import { CREATE_SKILL_TOOL, defaultPolicy } from "@ownbot/contracts";
import type { Db, SkillQuestionRow } from "@ownbot/db";
import { saveLearnedSkill } from "./skill-learning.ts";

const repo = vi.hoisted(() => ({ canManageLearnedSkill: vi.fn(), getSkillLearningMode: vi.fn(), installSkillQuestion: vi.fn(),
  insertAuditEvent: vi.fn(), loadPolicy: vi.fn(), skillQuestionBot: vi.fn(), getSkillRevision: vi.fn() }));
vi.mock("@ownbot/db", () => repo);

const id = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const question: SkillQuestionRow = { id: id(1), userId: id(2), botId: id(3), threadId: id(4), kind: "create", status: "pending",
  key: "create:weekly-report", createdAt: new Date(0), targetSkillId: null, targetRevisionId: null,
  draft: { name: "weekly-report", description: "Prepare the recurring report", whenToUse: "On reporting day", steps: ["Verify dates"],
    checks: [], askFirst: [], source: { threadId: id(4), turnIds: [id(5)] } } };
const db = {} as Db;

beforeEach(() => {
  vi.resetAllMocks();
  repo.canManageLearnedSkill.mockResolvedValue(true);
  repo.getSkillLearningMode.mockResolvedValue("automatic");
  repo.skillQuestionBot.mockResolvedValue({ id: question.botId, userId: question.userId });
  repo.loadPolicy.mockResolvedValue(defaultPolicy());
  repo.installSkillQuestion.mockResolvedValue("saved");
  repo.insertAuditEvent.mockResolvedValue({ id: id(7) });
});

test("automatic saves only after a committed governance decision", async () => {
  expect(await saveLearnedSkill(db, question, true)).toBe("saved");
  expect(repo.insertAuditEvent).toHaveBeenCalledWith(db, expect.objectContaining({ action: CREATE_SKILL_TOOL,
    decision: "allow", initiatorKind: "bot", target: { skillDigest: expect.any(String) } }));
  expect(repo.insertAuditEvent).toHaveBeenCalledBefore(repo.installSkillQuestion);
  repo.installSkillQuestion.mockClear();
  repo.insertAuditEvent.mockRejectedValueOnce(new Error("Audit unavailable"));
  await expect(saveLearnedSkill(db, question, true)).rejects.toThrow("Audit unavailable");
  expect(repo.installSkillQuestion).not.toHaveBeenCalled();
});

test("ask mode saves only on the person's card and audits the answer", async () => {
  repo.getSkillLearningMode.mockResolvedValue("ask");
  expect(await saveLearnedSkill(db, question, true)).toBe("disabled");
  expect(repo.installSkillQuestion).not.toHaveBeenCalled();
  expect(await saveLearnedSkill(db, question, false)).toBe("saved");
  expect(repo.insertAuditEvent.mock.calls.map(([, row]) => [row.eventType, row.decision])).toEqual([
    ["action.decided", "ask"], ["action.approved", "allow"], ["action.decided", "allow"],
  ]);
});

test("off and missing manage access block installation before audit", async () => {
  repo.getSkillLearningMode.mockResolvedValue("off");
  expect(await saveLearnedSkill(db, question, false)).toBe("disabled");
  repo.getSkillLearningMode.mockResolvedValue("automatic");
  repo.canManageLearnedSkill.mockResolvedValue(false);
  expect(await saveLearnedSkill(db, question, true)).toBe("not_found");
  expect(repo.insertAuditEvent).not.toHaveBeenCalled();
  expect(repo.installSkillQuestion).not.toHaveBeenCalled();
});

test("automatic respects explicit policy denies and asks", async () => {
  const personal = { id: id(7), label: "Skill change", botId: question.botId, match: { tools: [CREATE_SKILL_TOOL] } };
  repo.loadPolicy.mockResolvedValueOnce(defaultPolicy({ personalRules: [{ ...personal, effect: "deny" }] }));
  expect(await saveLearnedSkill(db, question, true)).toBe("policy_denied");
  repo.loadPolicy.mockResolvedValueOnce(defaultPolicy({ personalRules: [{ ...personal, effect: "ask" }] }));
  expect(await saveLearnedSkill(db, question, true)).toBe("approval_required");
  expect(repo.installSkillQuestion).not.toHaveBeenCalled();
});

test("a GitHub revision or a revision containing secrets stays read-only", async () => {
  const update: SkillQuestionRow = { ...question, kind: "update", targetSkillId: id(8), targetRevisionId: id(9) };
  repo.getSkillRevision.mockResolvedValueOnce({ source: "github" }).mockResolvedValueOnce({ source: "paste", content: "password=old-secret" });
  expect(await saveLearnedSkill(db, update, false)).toBe("read_only");
  expect(await saveLearnedSkill(db, update, false)).toBe("read_only");
  expect(repo.installSkillQuestion).not.toHaveBeenCalled();
});

test("a revision conflict is audited after governance and leaves the draft available", async () => {
  repo.installSkillQuestion.mockResolvedValue("revision_conflict");
  expect(await saveLearnedSkill(db, question, true)).toBe("revision_conflict");
  expect(repo.insertAuditEvent).toHaveBeenLastCalledWith(db, expect.objectContaining({
    eventType: "action.failed", decidedEventId: id(7), errorName: "SkillInstallError",
  }));
});
