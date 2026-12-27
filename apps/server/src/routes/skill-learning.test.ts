import type { Db } from "@ownbot/db";
import { Hono } from "hono";
import { beforeEach, expect, test, vi } from "vitest";
import type { Actor } from "../auth/app-auth.ts";
import { mapHttpError } from "../http/errors.ts";
import { createSkillLearningService } from "../services/skill-learning.ts";
import { skillLearningSettingsRoutes, skillQuestionRoutes } from "./skill-learning.ts";

const repo = vi.hoisted(() => ({ getSkillLearningMode: vi.fn(), setSkillLearningMode: vi.fn(), skillQuestionBot: vi.fn(),
  getSkillQuestion: vi.fn(), dismissSkillQuestion: vi.fn(), canManageLearnedSkill: vi.fn() }));
vi.mock("@ownbot/db", async (original) => ({ ...await original<typeof import("@ownbot/db")>(), ...repo }));

const id = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const db = {} as Db;
const member: Actor = { id: id(1), email: "member@example.test", name: null, role: "member" };
const settings = "/api/admin/host/skill-learning";
const question = `/api/threads/${id(2)}/skill-questions/${id(3)}`;

function appAs(actor: Actor) {
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("actor", actor); c.set("actorId", actor.id); await next(); });
  app.onError((error, c) => {
    const result = mapHttpError(error);
    if (result?.kind !== "json") throw error;
    return c.json(result.body, result.status);
  });
  const service = createSkillLearningService(db);
  app.route(settings, skillLearningSettingsRoutes(service));
  app.route("/api/threads", skillQuestionRoutes(service));
  return app;
}

const json = (method: string, body: object) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
beforeEach(() => vi.resetAllMocks());

test("only an owner or admin can read or change the host mode", async () => {
  repo.getSkillLearningMode.mockResolvedValue("automatic");
  repo.setSkillLearningMode.mockResolvedValue("ask");
  const unauthorized = appAs(member);
  expect((await unauthorized.request(settings)).status).toBe(403);
  expect((await unauthorized.request(settings, json("PUT", { mode: "off" }))).status).toBe(403);
  expect(repo.getSkillLearningMode).not.toHaveBeenCalled();
  expect(repo.setSkillLearningMode).not.toHaveBeenCalled();
  for (const role of ["owner", "admin"] as const) {
    const manager = appAs({ ...member, role });
    expect(await (await manager.request(settings)).json()).toEqual({ mode: "automatic" });
    expect(await (await manager.request(settings, json("PUT", { mode: "ask" }))).json()).toEqual({ mode: "ask" });
    expect((await manager.request(settings, json("PUT", { mode: "allow" }))).status).toBe(400);
  }
});

test("a shared bot member can dismiss their own draft and cannot save it", async () => {
  const scope = { userId: member.id, threadId: id(2), id: id(3) };
  const createdAt = new Date("2026-11-26T10:00:00.000Z");
  const row = { ...scope, botId: id(4), kind: "create", status: "pending", draft: { name: "weekly-report" }, createdAt };
  const app = appAs(member);
  repo.skillQuestionBot.mockResolvedValue({ id: id(4), userId: id(5) });
  repo.getSkillQuestion.mockResolvedValue(row);
  repo.canManageLearnedSkill.mockResolvedValue(false);
  expect((await app.request(question, json("POST", { decision: "save" }))).status).toBe(403);
  expect(repo.getSkillQuestion).toHaveBeenCalledWith(db, scope);
  expect(repo.getSkillLearningMode).not.toHaveBeenCalled();
  repo.dismissSkillQuestion.mockResolvedValue({ ...row, status: "dismissed" });
  expect(await (await app.request(question, json("POST", { decision: "dismiss" }))).json()).toMatchObject({
    status: "dismissed", createdAt: createdAt.toISOString(),
  });
  expect(repo.dismissSkillQuestion).toHaveBeenCalledExactlyOnceWith(db, scope);

  repo.getSkillQuestion.mockResolvedValue(undefined);
  expect((await appAs({ ...member, id: id(5), role: "owner" }).request(question, json("POST", { decision: "save" }))).status).toBe(404);
  expect((await app.request(question, json("POST", { decision: "save", permissions: ["always_allow"] }))).status).toBe(400);
});
