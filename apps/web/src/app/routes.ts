/** Routes share one vocabulary; only this module interprets URL parameters. */
import { AUDIT_OUTCOMES, AUDIT_VIEWS, INITIATOR_KINDS, MOBILE_SIGN_IN_PAGE, MessageIdSchema, MobileSignInFlowSchema, ProviderIdSchema, type AuditQuery, type ProviderId } from "@ownbot/contracts";
export const paths = {
  root: "/", botChat: "/b/:botId", newChat: "/c/new", chat: "/c/:threadId", bots: "/bots", bot: "/bots/:botId", botSection: "/bots/:botId/:section",
  tasks: "/tasks", task: "/tasks/:taskId", files: "/files",
  groups: "/groups", group: "/groups/:channelId",
  settings: "/settings", settingsSection: "/settings/:section", adminSection: "/settings/host/:section", integrationCallback: "/integrations/callback", missing: "*",
} as const;
/** The Audit page's filters, in its URL (Settings → Audit, and Admin → Audit with `userId`). */
export type AuditFilters = Partial<Pick<AuditQuery, "botId" | "threadId" | "runId" | "outcome" | "tool" | "view" | "initiator" | "from" | "to">> & { userId?: string };
export function readAuditFilters(search: string): AuditFilters {
  const params = new URLSearchParams(search);
  const text = (key: string) => params.get(key) || undefined;
  const view = AUDIT_VIEWS.find((value) => value === params.get("view"));
  return { botId: text("botId"), threadId: text("threadId"), runId: text("runId"), tool: text("tool"), userId: text("userId"), from: text("from"), to: text("to"),
    outcome: AUDIT_OUTCOMES.find((value) => value === params.get("outcome")), initiator: INITIATOR_KINDS.find((value) => value === params.get("initiator")),
    view: view === "everything" ? undefined : view };
}
/** The Audit page with these filters: `scope` "mine" is Settings → Audit, "everyone" is Admin → Audit. */
export function auditUrl(filters: AuditFilters, scope: "mine" | "everyone" = "mine"): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value && !(key === "view" && value === "everything") && !(key === "userId" && scope === "mine")) params.set(key, value);
  return (scope === "mine" ? settingsPath("audit") : adminPath("audit")) + queryString(params);
}
/** The account settings pages, in sidebar order (OpenBot `settings/*`). */
export const settingsSections = ["general", "workspace-providers", "providers", "voice", "skills", "connections", "devices", "vault", "secrets", "notifications", "approvals", "audit"] as const;
export const adminSections = ["people", "sign-in-activity", "boundaries", "approvals", "audit", "skill-learning"] as const;
export const botSections = ["general", "instructions", "runtime", "connections", "memory", "skills", "permissions", "routines", "messaging", "sandbox", "computer", "notifications"] as const;
export type SettingsSection = typeof settingsSections[number];
export type AdminSection = typeof adminSections[number];
export type BotSection = typeof botSections[number];
/** The account sections a bot's Connections page links to. */
export type AccountSection = Extract<SettingsSection, "general" | "connections" | "secrets">;
/**
 * The chat a URL opens: a bot's main chat (its default thread; `/` is the default bot's), a new
 * chat (with the bot it names, if any) or one stored thread.
 */
export type ChatUrl = { kind: "main"; botId?: string } | { kind: "new"; botId?: string } | { kind: "thread"; threadId: string };
/** `/bots` (the roster), `/bots/<bot>` (its profile) or `/bots/<bot>/<section>` (one settings section). */
export type BotsUrl = { kind: "roster" } | { kind: "bot"; botId: string; section: BotSection | null; routine?: string };
/** `/groups` (the list) or `/groups/<channel>` (one group's history). */
export type GroupsUrl = { kind: "list" } | { kind: "group"; channelId: string };
export interface ShellUrl { chat: ChatUrl | null; bots: BotsUrl | null; groups: GroupsUrl | null; settings: SettingsSection | null; admin: AdminSection | null }

/** A stored chat. */
export function chatPath(threadId: string, messageId?: string): string {
  const path = `/c/${encodeURIComponent(threadId)}`;
  return messageId ? `${path}?message=${encodeURIComponent(messageId)}` : path;
}
export function chatMessageTarget(search: string): string | undefined {
  return MessageIdSchema.safeParse(new URLSearchParams(search).get("message")).data;
}
/** A new chat; without a bot the page starts it with the default bot. */
export function newChatPath(botId?: string): string { return botId ? `${paths.newChat}?bot=${encodeURIComponent(botId)}` : paths.newChat; }
/** A bot's main chat: the page opens its default thread. */
export function botChatPath(botId: string): string { return `/b/${encodeURIComponent(botId)}`; }
export function computerPanelOpen(search: string): boolean {
  return new URLSearchParams(search).get("panel") === "computer";
}
export function withComputerPanel(destination: string): string {
  const [path = "", search] = destination.split("?", 2);
  const params = new URLSearchParams(search);
  params.set("panel", "computer");
  return path + queryString(params);
}
export function botComputerPath(botId: string): string {
  return withComputerPanel(botChatPath(botId));
}
/** A bot's profile, or one of its settings sections (a routine of Routines opens directly). */
export function botPath(botId: string, section?: BotSection, routine?: string): string {
  const base = `${paths.bots}/${encodeURIComponent(botId)}`;
  if (!section) return base;
  return `${base}/${section}${routine ? `?routine=${encodeURIComponent(routine)}` : ""}`;
}
export function taskPath(taskId?: string, fileId?: string): string {
  if (taskId === undefined) return paths.tasks;
  const path = `${paths.tasks}/${encodeURIComponent(taskId)}`;
  return fileId ? `${path}?file=${encodeURIComponent(fileId)}` : path;
}
export function readTaskFile(search: string): string | null { return new URLSearchParams(search).get("file"); }
export function withoutTaskFile(search: string): string {
  const params = new URLSearchParams(search);
  params.delete("file");
  return queryString(params);
}
export function readTaskId(path: string): string { return /^\/tasks\/([^/]+)$/.exec(path)?.[1] ?? ""; }
/** The group list, or one group. */
export function groupPath(channelId?: string): string { return channelId ? `${paths.groups}/${encodeURIComponent(channelId)}` : paths.groups; }
/** An account settings page; General is `/settings` itself. */
export function settingsPath(section: SettingsSection = "general"): string { return section === "general" ? paths.settings : `${paths.settings}/${section}`; }
export const providerUsageAnchor = "api-remote-agent-usage";
const providerAnchorPrefix = "provider-";
export const providerAnchor = (id: ProviderId): string => `${providerAnchorPrefix}${id}`;
export function providerSettingsPath(id: ProviderId): string { return `${settingsPath("providers")}#${providerAnchor(id)}`; }
export function readProviderAnchor(hash: string): ProviderId | undefined {
  const prefix = `#${providerAnchorPrefix}`;
  if (hash.startsWith(prefix)) return ProviderIdSchema.safeParse(hash.slice(prefix.length)).data;
}
export function adminPath(section: AdminSection): string { return `/settings/host/${section}`; }
function decode(segment: string): string | null { try { return decodeURIComponent(segment); } catch { return null; } }
function readChat(pathname: string, params: URLSearchParams): ChatUrl | null {
  if (pathname === paths.root) return { kind: "main" };
  const main = /^\/b\/([^/]+)\/?$/.exec(pathname);
  if (main) { const botId = decode(main[1]!); return botId === null ? null : { kind: "main", botId }; }
  if (pathname === paths.newChat || pathname === `${paths.newChat}/`) {
    const botId = params.get("bot");
    return botId ? { kind: "new", botId } : { kind: "new" };
  }
  const match = /^\/c\/([^/]+)\/?$/.exec(pathname);
  const threadId = match ? decode(match[1]!) : null;
  return threadId === null ? null : { kind: "thread", threadId };
}
function readBots(pathname: string, params: URLSearchParams): BotsUrl | null {
  if (pathname === paths.bots || pathname === `${paths.bots}/`) return { kind: "roster" };
  const match = /^\/bots\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname);
  const botId = match ? decode(match[1]!) : null;
  if (botId === null) return null;
  if (match![2] === undefined) return { kind: "bot", botId, section: null };
  const section = botSections.find((id) => id === match![2]);
  if (!section) return null;
  const routine = section === "routines" ? params.get("routine") : null;
  return routine ? { kind: "bot", botId, section, routine } : { kind: "bot", botId, section };
}
function readGroups(pathname: string): GroupsUrl | null {
  if (pathname === paths.groups || pathname === `${paths.groups}/`) return { kind: "list" };
  const match = /^\/groups\/([^/]+)\/?$/.exec(pathname);
  const channelId = match ? decode(match[1]!) : null;
  return channelId === null ? null : { kind: "group", channelId };
}
function readSettings(pathname: string): SettingsSection | null {
  if (pathname === paths.settings || pathname === `${paths.settings}/`) return "general";
  const match = /^\/settings\/([^/]+)\/?$/.exec(pathname);
  return settingsSections.find((id) => id !== "general" && id === match?.[1]) ?? null;
}
function readAdmin(pathname: string): AdminSection | null {
  const match = /^\/settings\/host\/([^/]+)\/?$/.exec(pathname);
  return adminSections.find((id) => id === match?.[1]) ?? null;
}
export function readShellUrl(pathname: string, search: string): ShellUrl {
  const params = new URLSearchParams(search);
  return { chat: readChat(pathname, params), bots: readBots(pathname, params), groups: readGroups(pathname), settings: readSettings(pathname), admin: readAdmin(pathname) };
}
function queryString(params: URLSearchParams): string { const value = params.toString(); return value ? `?${value}` : ""; }
/**
 * The bot settings page an old `?bot-settings=<section>[&routine=]` link meant, for the bot it was
 * about (an unknown section opens General). Null without one.
 */
export function botSettingsRedirect(search: string, botId: string): string | null {
  const params = new URLSearchParams(search);
  const raw = params.get("bot-settings");
  if (raw === null) return null;
  const section = botSections.find((id) => id === raw) ?? "general";
  return botPath(botId, section, section === "routines" ? params.get("routine") ?? undefined : undefined);
}
// Settings → Activity became Settings → Audit (GOV1): its filters still apply.
const LEGACY_PAGES: Readonly<Record<string, SettingsSection>> = { "/activity": "audit", "/settings/activity": "audit", "/notifications": "notifications" };
const LEGACY_ACCOUNT_SECTIONS: readonly AccountSection[] = ["general", "connections", "secrets"];
/**
 * Old links: `?settings=<section>` on any page, `/usage`, `/activity` and `/settings/activity`, `/notifications`, `/admin`,
 * `/?bot=&thread=`, `/?view=usage`, `/app/<bot>?thread=` and `?bot-settings=` with a known bot. A
 * thread opens as `/c/<thread>` (the page finds its bot); a bot alone starts a new chat with it.
 * `?bot-settings=` without a bot in the URL is resolved by the chat page once it knows the bot.
 */
/** Whether a connector's callback sent the browser to its page with a finished connection. */
export function integrationConnected(search: string): boolean { return new URLSearchParams(search).get("status") === "connected"; }
export function legacyRedirect(pathname: string, search: string): string | null {
  const params = new URLSearchParams(search);
  const settings = params.get("settings");
  const path = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
  if (settings !== null && settings !== "usage") return settingsPath(LEGACY_ACCOUNT_SECTIONS.find((id) => id === settings) ?? "general");
  if (settings === "usage" || path === "/usage" || path === "/settings/usage" || params.get("view") === "usage") {
    return `${settingsPath("providers")}#${providerUsageAnchor}`;
  }
  const page = LEGACY_PAGES[path];
  if (page) return settingsPath(page) + (page === "audit" ? search : "");
  if (path === "/admin") return adminPath("people") + search;
  const oldAdmin = adminSections.find((section) => path === `/admin/${section}`);
  if (oldAdmin) return adminPath(oldAdmin) + search;
  const app = /^\/app(?:\/([^/]+))?\/?$/.exec(pathname);
  const newChat = pathname === paths.newChat || pathname === `${paths.newChat}/`;
  const legacyRoot = pathname === paths.root && (params.has("bot") || params.has("thread"));
  if (!app && !legacyRoot && !(newChat && params.has("bot") && params.has("bot-settings"))) return null;
  const botId = app?.[1] ? decode(app[1]) : params.get("bot");
  const threadId = params.get("thread");
  if (botId && params.has("bot-settings") && !threadId) return botSettingsRedirect(search, botId);
  if (threadId) {
    // The chat page turns a remaining bot-settings link into its bot's settings page.
    const kept = new URLSearchParams();
    for (const key of ["bot-settings", "routine"]) { const value = params.get(key); if (value !== null) kept.set(key, value); }
    return chatPath(threadId) + queryString(kept);
  }
  return botId ? newChatPath(botId) : paths.root;
}
export function browserOrigin(): string { return window.location.origin; }
export function browserPath(): string { return window.location.pathname; }
export function reloadPage(): void { window.location.reload(); }
export function navigateAway(url: string): void { window.location.assign(url); }
export function replaceBrowserLocation(url: string): void { window.location.replace(url); }
export function invitationLink(code: string): string {
  const url = new URL(paths.root, browserOrigin());
  url.hash = new URLSearchParams({ invite: code }).toString();
  return url.href;
}
export function invitationCode(): string {
  return new URLSearchParams(window.location.hash.slice(1)).get("invite") ?? "";
}
/** The device request named in the link that the mobile app opens. */
export function mobileSignInFlow() {
  if (browserPath() !== MOBILE_SIGN_IN_PAGE) return undefined;
  return MobileSignInFlowSchema.shape.flowId.safeParse(
    new URLSearchParams(window.location.hash.slice(1)).get("flow"),
  ).data;
}

export function subscribeToInvitationLocation(listener: () => void): () => void {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}
export function signInLocation(): { error: string | null; returnTo: string } {
  const url = new URL(window.location.href);
  const error = url.searchParams.get("error");
  url.searchParams.delete("error");
  url.searchParams.delete("error_description");
  return { error, returnTo: url.toString() };
}
