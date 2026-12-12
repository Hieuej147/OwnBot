import { BotSkillListSchema, SkillDetailSchema, SkillListSchema, SkillRevisionSchema, SkillImportPreviewSchema, SkillImportResultSchema, SkillImportSaveSchema, SkillWriteResultSchema, type SkillImportConfirmation, type SetBotSkill, type WriteSkillRevision } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

const library = "/api/skills";
const item = (skillId: string) => `${library}/${encodeURIComponent(skillId)}`;
const forBot = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/skills`;
const binding = (botId: string, skillId: string) => `${forBot(botId)}/${encodeURIComponent(skillId)}`;
const json = (method: string, body: unknown) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export const listSkills = async () => SkillListSchema.parse(await apiJson(library));
export const getSkill = async (skillId: string) => SkillDetailSchema.parse(await apiJson(item(skillId)));
export const getSkillRevision = async (skillId: string, revisionId: string) =>
  SkillRevisionSchema.parse(await apiJson(`${item(skillId)}/revisions/${encodeURIComponent(revisionId)}`));
export const listBotSkills = async (botId: string) => BotSkillListSchema.parse(await apiJson(forBot(botId)));

export async function saveSkill(input: WriteSkillRevision & { slug: string }, skillId?: string) {
  const { slug, ...revision } = input;
  return SkillWriteResultSchema.parse(await apiJson(
    skillId ? `${item(skillId)}/revisions` : library, json("POST", skillId ? revision : { ...revision, slug }),
  ));
}

export const deleteSkill = (skillId: string) => apiNoContent(item(skillId), { method: "DELETE" });
export const setBotSkill = (botId: string, skillId: string, input: SetBotSkill) => apiNoContent(binding(botId, skillId), json("PUT", input));
export const pinBotSkill = (botId: string, skillId: string, revisionId: string) =>
  apiNoContent(`${binding(botId, skillId)}/revision`, json("PATCH", { revisionId }));

export const copySkill = async (skillId: string, slug: string) => SkillDetailSchema.parse(await apiJson(`${item(skillId)}/copy`, json("POST", { slug })));

function upload(body: File | FormData) {
  return { method: "POST", body, ...(body instanceof File ? { headers: { "content-type": "application/zip" } } : {}) };
}

export const previewSkillUpload = async (body: File | FormData) => SkillImportPreviewSchema.parse(await apiJson(`${library}/import/preview`, upload(body)));
export const saveSkillUpload = async (body: File | FormData, confirmation: SkillImportConfirmation) => {
  const query = new URLSearchParams({ digest: confirmation.digest, expectedRevisionId: confirmation.expectedRevisionId ?? "" });
  return SkillImportSaveSchema.parse(await apiJson(`${library}/import/save?${query}`, upload(body)));
};

type GithubInput = { url?: string; path?: string; commit?: string; updateSkillId?: string };
export const previewGithubSkill = async (input: GithubInput) => SkillImportResultSchema.parse(await apiJson(`${library}/import/github`, json("POST", input)));
export const saveGithubSkill = async (input: GithubInput & { confirmation: SkillImportConfirmation }) =>
  SkillImportSaveSchema.parse(await apiJson(`${library}/import/github`, json("POST", input)));
