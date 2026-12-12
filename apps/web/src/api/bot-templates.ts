import {
  BotResponseSchema, BotTemplateListSchema, BotTemplatePreviewResponseSchema, BotTemplateProblemSchema, BotTemplateSchema,
  type InstallBotTemplate,
} from "@ownbot/contracts";
import { ApiError, apiJson } from "./client";

export async function listBotTemplates() {
  return BotTemplateListSchema.parse(await apiJson<unknown>("/api/bot-templates")).templates;
}

export async function previewBotTemplate(file: File) {
  return BotTemplatePreviewResponseSchema.parse(await apiJson<unknown>("/api/bot-templates/preview", {
    method: "POST", headers: { "content-type": "application/json" }, body: file,
  }));
}

export async function installBotTemplate(input: InstallBotTemplate) {
  return BotResponseSchema.parse(await apiJson<unknown>("/api/bot-templates/install", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  })).bot;
}

export async function exportBotTemplate(botId: string) {
  return BotTemplateSchema.parse(await apiJson<unknown>(`/api/bots/${encodeURIComponent(botId)}/template`));
}

const problems = BotTemplateProblemSchema.array().min(1);

export function botTemplateErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== "object" || !("problems" in error.body)) return fallback;
  const parsed = problems.safeParse(error.body.problems);
  return parsed.success ? parsed.data.map(({ message }) => message).join(" ") : fallback;
}
