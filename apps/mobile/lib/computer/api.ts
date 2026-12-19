import {
  ComputerActivitySchema, ComputerPanelStatusSchema, ComputerScreenStatusSchema, ConditionalScreenSessionSchema, OwnerFileListSchema, PendingTakeoversSchema, ScreenSessionSchema,
  type ComputerLifecycleAction, type ScreenAction, type ScreenSession,
} from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { hostJson, HostResponseError, jsonInit } from "../api/json";
import { screenCapability } from "./screen-session";

const root = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/sandbox`;

export const readComputer = (request: HostRequest, botId: string, signal: AbortSignal) =>
  hostJson(request, `${root(botId)}/screen/status?desktop=1`, ComputerScreenStatusSchema, { signal });

export const changeComputer = (request: HostRequest, botId: string, action: ComputerLifecycleAction) =>
  hostJson(request, `${root(botId)}/screen/${action}`, ComputerPanelStatusSchema, { method: "POST" });

export const readTakeovers = (request: HostRequest, signal: AbortSignal) =>
  hostJson(request, "/api/sandbox/takeovers", PendingTakeoversSchema, { signal });

export const openScreen = (request: HostRequest, botId: string, action: ScreenAction, takeoverId?: string) =>
  hostJson(request, `${root(botId)}/screen/${action}`, ScreenSessionSchema, takeoverId ? jsonInit("POST", { takeoverId }) : { method: "POST" });

export const viewScreenIfAttached = (request: HostRequest, botId: string) =>
  hostJson(request, `${root(botId)}/screen/view?ifAttached=1`, ConditionalScreenSessionSchema, { method: "POST" });

export function renewScreen(request: HostRequest, botId: string, session: ScreenSession) {
  return hostJson(request, `${root(botId)}/screen/renew`, ScreenSessionSchema, jsonInit("POST", { capability: screenCapability(session) }));
}

export const listWorkspace = (request: HostRequest, botId: string, path: string, signal: AbortSignal) =>
  hostJson(request, `${root(botId)}/files?path=${encodeURIComponent(path)}`, OwnerFileListSchema, { signal });

export const workspaceFilePath = (botId: string, path: string) => `${root(botId)}/files/download?path=${encodeURIComponent(path)}`;

export const readActivity = (request: HostRequest, botId: string, signal: AbortSignal) =>
  hostJson(request, `${root(botId)}/activity`, ComputerActivitySchema, { signal });

export function lifecycleFailure(error: unknown, action: "start" | "wake" | "stop") {
  const code = error instanceof HostResponseError && error.status === 409 ? error.code : undefined;
  if (code === "provider_private_only") return "This provider or sign-in method requires Private Computer mode.";
  if (code === "busy") return action === "stop" ? "The bot is using the computer. Stop the run in the chat first."
    : "The computer is busy. Try again when the current operation finishes.";
  return action === "stop" ? "Could not stop the computer." : "Could not start the computer.";
}
