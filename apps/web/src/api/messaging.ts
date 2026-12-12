import { MessagingBindingListSchema, MessagingBindingResponseSchema, MessagingDeliveryListSchema, MessagingIntegrationListSchema, MessagingMemoryListSchema, type MessagingBindingBody, type MessagingCredential, type MessagingProvider } from "@ownbot/contracts";
import { apiJson, apiNoContent, getApiClientConfig, resolveUrl } from "./client";
const path = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/messaging`;
const json = (body: object): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
export async function listMessaging(botId: string) { return MessagingIntegrationListSchema.parse(await apiJson<unknown>(`${path(botId)}/integrations`)); }
export async function configureMessaging(botId: string, credential: MessagingCredential, rotate: boolean) { return MessagingIntegrationListSchema.parse(await apiJson<unknown>(`${path(botId)}/integrations/${credential.provider}/${rotate ? "rotate" : "setup"}`, json(credential))); }
export async function revokeMessaging(botId: string, provider: MessagingProvider) { await apiNoContent(`${path(botId)}/integrations/${provider}`, { method: "DELETE" }); }
export async function listBindings(botId: string) { return MessagingBindingListSchema.parse(await apiJson<unknown>(`${path(botId)}/bindings`)).bindings; }
export async function allowBinding(botId: string, body: MessagingBindingBody) { return MessagingBindingResponseSchema.parse(await apiJson<unknown>(`${path(botId)}/bindings`, json(body))).binding; }
export async function revokeBinding(botId: string, id: string) { await apiNoContent(`${path(botId)}/bindings/${encodeURIComponent(id)}`, { method: "DELETE" }); }
function memoryPath(botId: string, bindingId: string) { return `${path(botId)}/bindings/${encodeURIComponent(bindingId)}/memories`; }
export async function listBindingMemories(botId: string, bindingId: string) {
  return MessagingMemoryListSchema.parse(await apiJson<unknown>(memoryPath(botId, bindingId))).memories;
}
export async function deleteBindingMemory(botId: string, bindingId: string, memoryId: string) {
  await apiNoContent(`${memoryPath(botId, bindingId)}/${encodeURIComponent(memoryId)}`, { method: "DELETE" });
}
export async function listDeliveries(botId: string) { return MessagingDeliveryListSchema.parse(await apiJson<unknown>(`${path(botId)}/deliveries`)).deliveries; }
export function messagingUrl(provider: MessagingProvider, id: string) { return new URL(resolveUrl(getApiClientConfig().baseUrl ?? "", `/api/messaging/${provider}/${encodeURIComponent(id)}`), getApiClientConfig().origin).href; }
