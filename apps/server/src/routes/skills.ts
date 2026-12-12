import { CreateSkillSchema, GithubCommitSchema, PinSkillSchema, SetBotSkillSchema, SKILL_UPLOAD_MAX_BYTES, SkillDigestSchema, SkillIdSchema, SkillImportConfirmationSchema, WriteSkillRevisionSchema } from "@ownbot/contracts";
import { readSkillBytes } from "../../../../packages/contracts/src/skills.node.ts";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { SkillError, type SkillService } from "../services/skills.ts";
import { readSkillFolder, readSkillZip } from "../services/skill-archive.ts";
import { parseBody, parseBotId } from "./bots.ts";

function id(raw: string | undefined): string {
  const parsed = parseBotId(raw ?? "");
  if (!parsed) throw new SkillError("not_found");
  return parsed;
}

function skillId(raw: string) {
  const parsed = SkillIdSchema.safeParse(raw);
  if (!parsed.success) throw new SkillError("not_found");
  return parsed.data;
}

function revisionId(raw: string) {
  return SkillDigestSchema.safeParse(raw).success ? raw : id(raw);
}

const githubBody = z.object({
  url: z.string().max(2048).optional(), path: z.string().max(1024).optional(), commit: GithubCommitSchema.optional(),
  updateSkillId: SkillIdSchema.optional(), confirmation: SkillImportConfirmationSchema.optional(),
}).strict();

async function upload(c: Context) {
  try {
    const length = c.req.header("content-length");
    const type = c.req.header("content-type") ?? "";
    const body = await readSkillBytes(c.req.raw.body, SKILL_UPLOAD_MAX_BYTES, length === undefined ? undefined : Number(length));
    if (type.startsWith("multipart/form-data;")) {
      return await readSkillFolder(await new Response(new Uint8Array(body), { headers: { "content-type": type } }).formData());
    }
    if (type === "application/zip") return readSkillZip(body);
    throw new Error("Upload a ZIP file or a skill folder.");
  } catch (error) {
    throw new SkillError("invalid_skill", error instanceof Error && error.name === "Error" ? error.message : "Invalid skill upload.");
  }
}

export function skillRoutes(service: SkillService): Hono {
  const app = new Hono();
  app.get("/", async (c) => c.json(await service.list(c.get("actorId"))));
  app.post("/", async (c) => c.json(await service.create(c.get("actorId"), await parseBody(c, CreateSkillSchema)), 201));
  app.post("/import/preview", async (c) => c.json(await service.preview(c.get("actorId"), await upload(c))));
  app.post("/import/save", async (c) => {
    const expected = c.req.query("expectedRevisionId");
    const parsed = SkillImportConfirmationSchema.safeParse({ digest: c.req.query("digest"), expectedRevisionId: expected === "" ? null : expected });
    if (!parsed.success) throw new SkillError("invalid_skill", "Preview the skill before saving it.");
    return c.json(await service.saveImport(c.get("actorId"), await upload(c), parsed.data));
  });
  app.post("/import/github", async (c) => c.json(await service.githubImport(c.get("actorId"), await parseBody(c, githubBody))));
  app.post("/:skillId/copy", async (c) => c.json(await service.copy(c.get("actorId"), skillId(c.req.param("skillId")),
    (await parseBody(c, CreateSkillSchema.pick({ slug: true }))).slug), 201));
  app.get("/:skillId", async (c) => c.json(await service.detail(c.get("actorId"), skillId(c.req.param("skillId")))));
  app.get("/:skillId/revisions/:revisionId", async (c) => c.json(await service.revision(c.get("actorId"), skillId(c.req.param("skillId")), revisionId(c.req.param("revisionId")))));
  app.post("/:skillId/revisions", async (c) => {
    const userId = c.get("actorId");
    const skill = await service.ownedSkill(userId, skillId(c.req.param("skillId")));
    return c.json(await service.revise(userId, skill, await parseBody(c, WriteSkillRevisionSchema)), 201);
  });
  app.delete("/:skillId", async (c) => {
    await service.remove(c.get("actorId"), skillId(c.req.param("skillId")));
    return c.body(null, 204);
  });
  return app;
}

export function botSkillRoutes(service: SkillService): Hono {
  const app = new Hono();
  async function scope(c: Context) {
    const userId = c.get("actorId");
    const botId = id(c.req.param("botId"));
    const selectedSkill = skillId(c.req.param("skillId") ?? "");
    await service.bot(userId, botId);
    await service.ownedSkill(userId, selectedSkill);
    return { userId, botId, skillId: selectedSkill };
  }
  app.get("/", async (c) => c.json(await service.listForBot(c.get("actorId"), id(c.req.param("botId")))));
  app.put("/:skillId", async (c) => {
    const { userId, botId, skillId } = await scope(c);
    const { enabled, revisionId: revision } = await parseBody(c, SetBotSkillSchema);
    await service.set(userId, botId, skillId, { enabled, ...(revision !== undefined ? { revisionId: revisionId(revision) } : {}) });
    return c.body(null, 204);
  });
  app.patch("/:skillId/revision", async (c) => {
    const { userId, botId, skillId } = await scope(c);
    const { revisionId: revision } = await parseBody(c, PinSkillSchema);
    await service.pin(userId, botId, skillId, revisionId(revision));
    return c.body(null, 204);
  });
  return app;
}
