import { WebsiteLoginResponseSchema, WebsiteLoginsResponseSchema, type WebsiteLoginInput } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

const endpoint = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/sandbox/website-logins`;

export async function getWebsiteLogins(botId: string) {
  return WebsiteLoginsResponseSchema.parse(await apiJson<unknown>(endpoint(botId))).logins;
}

export async function saveWebsiteLogin(botId: string, input: WebsiteLoginInput, id?: string) {
  const path = id ? `${endpoint(botId)}/${encodeURIComponent(id)}` : endpoint(botId);
  const response = await apiJson<unknown>(path, {
    method: id ? "PUT" : "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(id ? { fields: input.fields } : input),
  });
  return WebsiteLoginResponseSchema.parse(response).login;
}

export async function deleteWebsiteLogin(botId: string, id: string) {
  await apiNoContent(`${endpoint(botId)}/${encodeURIComponent(id)}`, { method: "DELETE" });
}
