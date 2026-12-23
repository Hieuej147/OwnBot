import { ComputerPanelStatusSchema, ComputerScreenStatusSchema, ConditionalScreenSessionSchema, PendingTakeoversSchema, SCREEN_CAPABILITY_HEADER, ScreenSessionSchema, type ComputerLifecycleAction, type ScreenAction, type ScreenSession } from "@ownbot/contracts";
import { apiFetch, apiJson, getApiClientConfig } from "./client";

const screenPath = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/sandbox/screen`;

export function isScreenRelayOrigin(origin: string): boolean {
  return !import.meta.env.PROD || origin === getApiClientConfig().origin;
}

export function screenCapability(session: ScreenSession): string {
  const url = new URL(session.url);
  const capability = /^\/screen\/([\w.-]+)\/embed\.html$/.exec(url.pathname)?.[1];
  if (!capability || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash ||
      !isScreenRelayOrigin(url.origin)) throw new Error("Invalid computer screen URL");
  return capability;
}

export async function getComputerStatus(botId: string, signal?: AbortSignal) {
  return ComputerPanelStatusSchema.parse(await apiJson<unknown>(`${screenPath(botId)}/status`, { signal }));
}

export async function getComputerScreenStatus(botId: string, signal?: AbortSignal) {
  return ComputerScreenStatusSchema.parse(await apiJson<unknown>(`${screenPath(botId)}/status?desktop=1`, { signal }));
}

export async function postComputerAction(botId: string, action: ComputerLifecycleAction, signal?: AbortSignal) {
  return ComputerPanelStatusSchema.parse(await apiJson<unknown>(`${screenPath(botId)}/${action}`, { method: "POST", signal }));
}

/** Asks the host to start the bot's computer ahead of the first reply. The host decides whether it is needed. */
export async function prewarmComputer(botId: string): Promise<void> {
  const response = await apiFetch(`${screenPath(botId)}/prewarm`, { method: "POST" });
  await response.body?.cancel();
}

export async function getPendingTakeovers(signal?: AbortSignal) {
  return PendingTakeoversSchema.parse(await apiJson<unknown>("/api/sandbox/takeovers", { signal }));
}

async function post(botId: string, action: ScreenAction | "renew", body?: object) {
  const value = await apiJson<unknown>(`${screenPath(botId)}/${action}`, {
    method: "POST",
    ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const session = ScreenSessionSchema.parse(value);
  screenCapability(session);
  return session;
}

export function postScreenAction(botId: string, action: ScreenAction, takeoverId?: string) {
  return post(botId, action, takeoverId ? { takeoverId } : undefined);
}

export async function viewScreenIfAttached(botId: string) {
  const session = ConditionalScreenSessionSchema.parse(await apiJson<unknown>(`${screenPath(botId)}/view?ifAttached=1`, { method: "POST" }));
  if (session) screenCapability(session);
  return session;
}

export async function refreshScreen(botId: string, session: ScreenSession) {
  if (session.mode === "view") return viewScreenIfAttached(botId);
  return post(botId, "renew", { capability: screenCapability(session) });
}

export async function captureScreenshot(botId: string, session: ScreenSession, signal: AbortSignal) {
  const response = await apiFetch(`${screenPath(botId)}/screenshot`, {
    method: "POST", headers: { [SCREEN_CAPABILITY_HEADER]: screenCapability(session) }, signal,
  });
  if (!response.ok || response.headers.get("content-type") !== "image/jpeg") throw new Error("Could not save screenshot");
  const filename = /filename="(screen-[\d-]+\.jpg)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "screen.jpg";
  return { blob: await response.blob(), filename };
}
