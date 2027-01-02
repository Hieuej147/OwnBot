import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createElement } from "react";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { button, click, field, mount, mountComponent, settled, type, type Mounted } from "../bots/connectors/test-dom";
import { OwnerProviderControls } from "./owner-provider-controls";
import { PersonSchema } from "@ownbot/contracts";
import { TooltipProvider } from "../ui/tooltip";
import SettingsLayout from "../../pages/settings/settings-layout";
import AdminPage from "../../pages/admin/admin-page";
import { useShellNavigation } from "../../app/use-shell-navigation";
import AccountSettings from "../account/account-settings";
import { RouterProvider, createMemoryRouter } from "react-router-dom";
import { paths, adminPath, settingsPath } from "../../app/routes";
import { describeAuthEvent } from "./sign-in-activity-section";

/**
 * An administrator's People and Sign-in activity sections (rakazo settings
 * layout), hidden from members and in single-user mode; removing access asks first.
 */

notifyManager.setScheduler(queueMicrotask);
const ADMIN = "11111111-1111-4111-8111-111111111111";
const MEMBER = "22222222-2222-4222-8222-222222222222";
const BOSS = "33333333-3333-4333-8333-333333333333";
const at = "2099-11-07T09:00:00.000Z";
const person = (id: string, email: string, extra: Record<string, unknown> = {}) => ({ id, email, name: null, role: "member", configuredAdmin: false, revoked: false, lastSignedInAt: at, createdAt: at, ...extra });
let answers: Record<string, { status: number; body: unknown }>;
const fetchMock = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
  const answer = answers[`${_init?.method ?? "GET"} ${String(url)}`];
  if (!answer) throw new Error(`Unexpected request: ${_init?.method ?? "GET"} ${url}`);
  return { ok: answer.status < 300, status: answer.status, json: async () => answer.body } as Response;
});
let mounted: Mounted | undefined;
let client: QueryClient;

beforeEach(() => {
  for (const key of ["Node", "NodeFilter", "Element", "Event", "CustomEvent", "MutationObserver", "HTMLInputElement", "KeyboardEvent", "PointerEvent"] as const) if (key in window) vi.stubGlobal(key, window[key as keyof Window]);
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", fetchMock);
  answers = {
    "GET /api/auth-config": { status: 200, body: { mode: "providers", providers: [{ id: "google", name: "Google" }] } },
    "GET /api/me": { status: 200, body: { user: { id: ADMIN, email: "admin@example.com", name: null, role: "admin" } } },
    "GET /api/admin/host/member-web-access": { status: 200, body: { allowed: false } },
    "GET /api/admin/invitations": { status: 200, body: { invitations: [] } },
    "GET /api/admin/people?teamQuotas=1": {
      status: 200,
      body: { people: [person(ADMIN, "admin@example.com", { role: "admin" }), person(MEMBER, "member@example.com"), person(BOSS, "boss@example.com", { role: "owner", configuredAdmin: true })] },
    },
    "GET /api/admin/sign-in-activity?limit=50": {
      status: 200,
      body: { events: [{ id: "44444444-4444-4444-8444-444444444444", type: "person.access_revoked", at, actor: { id: ADMIN, email: "admin@example.com" }, person: { id: MEMBER, email: "member@example.com" }, role: null, reason: null }] },
    },
    [`GET /api/admin/people/${MEMBER}/web-access`]: { status: 200, body: { allowed: false } },
    [`POST /api/admin/people/${MEMBER}/revoke`]: { status: 204, body: null },
  };
});
afterEach(async () => {
  mounted?.unmount();
  mounted = undefined;
  await settled(() => {});
  client?.clear();
  fetchMock.mockClear();
  vi.unstubAllGlobals();
});

function AdminRoute() {
  const { state } = useShellNavigation();
  return state.admin ? createElement(AdminPage, { section: state.admin }) : null;
}
async function show(path: string) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  const router = createMemoryRouter([
    { path: paths.root, element: createElement("p", null, "Chats home") },
    { element: createElement(SettingsLayout), children: [
      { path: paths.settings, element: createElement(AccountSettings, { section: "general" }) },
      { path: paths.settingsSection, element: createElement("p", null, "Host setting content") },
      { path: paths.adminSection, element: createElement(AdminRoute) },
    ] },
  ], { initialEntries: [path] });
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(TooltipProvider, null, createElement(RouterProvider, { router }))));
  await settled(() => {});
  return document.body;
}
const adminNav = (page: HTMLElement) => [...page.querySelectorAll('nav[aria-label="Host administration"] a')].map((item) => item.textContent);
// Activates the trigger the way a browser does for a click or Enter on a button.
const open = (trigger: HTMLElement) => click(trigger);

test("Host administration and personal settings have separate navigation", async () => {
  const page = await show(settingsPath());
  expect(page.textContent).toContain("admin@example.com");
  expect(button(page, "Sign out")).toBeDefined();
  mounted?.unmount();
  expect(adminNav(await show(adminPath("people")))).toEqual([
    "People", "Sign-in activity", "Boundaries", "Host approvals", "Host audit",
    "Skill learning", "Host providers", "Voice",
  ]);
  mounted?.unmount();

  answers["GET /api/me"] = { status: 200, body: { user: { id: MEMBER, email: "member@example.com", name: null, role: "member" } } };
  fetchMock.mockClear();
  const member = await show(adminPath("people"));
  expect(member.textContent).toContain("Chats home");
  expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/admin/"))).toBe(false);
  mounted?.unmount();

  const memberVoice = await show(settingsPath("voice"));
  expect(memberVoice.textContent).toContain("member@example.com");
  expect(memberVoice.textContent).not.toContain("Host setting content");
  mounted?.unmount();

  answers["GET /api/auth-config"] = { status: 200, body: { mode: "single_user" } };
  answers["GET /api/me"] = { status: 200, body: { user: { id: ADMIN, email: "dev@ownbot.local", name: null, role: "admin" } } };
  const single = await show(settingsPath());
  expect(single.textContent).toContain("Single-user mode");
});

test("People lists everybody with badges; nobody can act on themselves or a configured admin; removing asks first", async () => {
  const page = await show(adminPath("people"));
  expect(page.textContent).toContain("member@example.com");
  expect(page.textContent).toContain("Owner");
  expect(() => button(page, "Actions for admin@example.com")).toThrow();
  expect(() => button(page, "Actions for boss@example.com")).toThrow();

  await open(button(page, "Actions for member@example.com"));
  const remove = [...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === "Remove access…") as HTMLElement;
  expect(remove).toBeDefined();
  await click(remove);
  expect(document.body.textContent).toContain("Remove member@example.com?");
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/revoke"))).toBe(false);
  await click(button(document.body, "Remove access"));
  const revoke = fetchMock.mock.calls.find(([url]) => String(url) === `/api/admin/people/${MEMBER}/revoke`);
  expect(revoke?.[1]).toMatchObject({ method: "POST", credentials: "same-origin" });
});

test("Sign-in activity reads as sentences", async () => {
  const page = await show(adminPath("sign-in-activity"));
  expect(page.textContent).toContain("admin@example.com removed access for member@example.com");
  expect(describeAuthEvent({ id: "x", type: "session.refused", at, actor: { id: MEMBER, email: null }, person: { id: MEMBER, email: null }, role: null, reason: "email_domain" })).toBe(
    "a removed person was refused at sign-in (email domain not admitted)",
  );
});

test.each(["admin", "owner"] as const)("invitation controls match the %s role", async (role) => {
  answers["GET /api/me"] = { status: 200, body: { user: { id: ADMIN, email: "admin@example.com", name: null, role } } };
  answers["GET /api/admin/invitations"] = { status: 200, body: {
    invitations: [{ id: MEMBER, email: "invitee@example.com", role: "admin", expiresAt: at }],
  } };
  const page = await show(adminPath("people"));
  const invitation = page.querySelector('section[aria-labelledby="host-invitations"]')!;
  expect(invitation.textContent).toContain("invitee@example.com");
  expect([...invitation.querySelectorAll("option")].map(({ value }) => value)).toEqual(role === "owner" ? ["member", "admin"] : ["member"]);
  expect([...invitation.querySelectorAll("button")].some(({ textContent }) => textContent === "Revoke")).toBe(role === "owner");
});

test("the owner can set a member's bot access and private bots stay off the grant form", async () => {
  const botId = "55555555-5555-4555-8555-555555555555";
  const access = `/api/admin/people/${MEMBER}/access`;
  const bot = {
    id: botId, name: "Shared bot", description: "", instructions: "", color: "#123456", avatar: null,
    modelId: null, thinkingLevel: null, reasoningDisplay: "on", runtime: { kind: "cli", provider: null },
    pinned: false, position: 0, memoryLimit: 64, memoryReviewInterval: 20, archivedAt: null,
    createdAt: at, updatedAt: at, lastActivityAt: null, lastMessagePreview: null, activity: { running: null, lastFailure: null, chats: [] }, pendingApprovals: 0,
  };
  answers["GET /api/me"] = { status: 200, body: { user: { id: BOSS, email: "boss@example.com", name: null, role: "owner" } } };
  answers["GET /api/admin/member-providers"] = { status: 200, body: { providers: [] } };
  answers["GET /api/bots"] = { status: 200, body: { bots: [bot, { ...bot, id: ADMIN, name: "Private bot", memberPrivate: true }] } };
  answers["GET /api/mcp-servers"] = { status: 200, body: { servers: [] } };
  answers[`GET ${access}`] = { status: 200, body: { bots: [botId], botLevels: [{ botId, level: "chat" }], mcpServers: [] } };
  answers[`GET /api/admin/people/${MEMBER}/sessions`] = { status: 200, body: { sessions: [] } };
  answers[`PUT ${access}/bots/${botId}`] = { status: 204, body: null };
  const page = await show(adminPath("people"));
  const person = [...page.querySelectorAll("li")].find((row) => row.textContent?.includes("member@example.com"))!;
  await click(button(person, "Access and sessions"));
  const level = person.querySelector<HTMLSelectElement>('[aria-label="Shared bot access"]')!;
  expect(level.value).toBe("chat");
  expect([...level.options].map((option) => option.value)).toEqual(["none", "chat", "manage"]);
  expect(person.querySelector('[aria-label="Private bot access"]')).toBeNull();
  await type(level, "manage");
  const change = fetchMock.mock.calls.find(([url, init]) => String(url) === `${access}/bots/${botId}` && init?.method === "PUT");
  expect(JSON.parse(String(change?.[1]?.body))).toMatchObject({ level: "manage" });
});

test("opening a person's access keeps their name and email beside the avatar", async () => {
  answers["GET /api/me"] = { status: 200, body: { user: { id: BOSS, email: "boss@example.com", name: null, role: "owner" } } };
  answers["GET /api/admin/member-providers"] = { status: 200, body: { providers: [] } };
  answers["GET /api/bots"] = { status: 200, body: { bots: [] } };
  answers["GET /api/mcp-servers"] = { status: 200, body: { servers: [] } };
  answers[`GET /api/admin/people/${MEMBER}/access`] = { status: 200, body: { bots: [], botLevels: [], mcpServers: [] } };
  answers[`GET /api/admin/people/${MEMBER}/sessions`] = { status: 200, body: { sessions: [] } };
  const page = await show(adminPath("people"));
  const person = [...page.querySelectorAll("li")].find((row) => row.textContent?.includes("member@example.com"))!;
  await click(button(person, "Access and sessions"));
  const email = [...person.querySelectorAll("span")].find((span) => span.textContent === "member@example.com")!;
  // The panel shares the name column, so opening it cannot squeeze the name out of the row.
  expect(email.closest("div.flex-1")?.contains(button(person, "Access and sessions"))).toBe(true);
});

test("the owner grant and Team key forms submit usage limits for the chosen provider", async () => {
  const grantPath = `/api/admin/people/${MEMBER}/owner-providers/claude`;
  const quotaPath = `/api/admin/people/${MEMBER}/team-providers/pi/quota`;
  answers[`PUT ${grantPath}`] = { status: 204, body: null };
  answers[`PUT ${quotaPath}`] = { status: 204, body: null };
  const usage = { dailyRunLimit: null, concurrentRunLimit: null, dailyRuns: 1, activeRuns: 0, resetsAt: at,
    dailyTokens: 150, dailyTokenLimit: 200, dailyCostUsd: 0.25, dailyCostLimitUsd: 2 };
  mounted = await mountComponent(OwnerProviderControls, { person: PersonSchema.parse(person(MEMBER, "member@example.com", {
    ownerProviders: [{ ...usage, provider: "claude", mode: "owner_subscription" }],
    sharedProviders: [{ ...usage, provider: "pi", mode: "shared" }, { ...usage, provider: "codex", mode: "shared" }],
  })) });
  const forms = [...mounted.container.querySelectorAll("form")];
  const grant = forms.find((form) => form.querySelector("p")?.textContent === "Use my Claude Code account")!;
  const team = forms.find((form) => form.querySelector("p")?.textContent?.includes("Pi Team key"))!;
  const codex = forms.find((form) => form.querySelector("p")?.textContent?.includes("Codex Team key"))!;
  expect(grant.textContent).toContain("estimate based on API prices");
  expect(team.textContent).toContain("150 of 200 tokens · $0.25 of $2.00 daily cost");
  expect(codex.textContent).toContain("Daily token limit");
  expect(codex.textContent).not.toContain("Daily cost limit");
  await type(field(grant, "Daily token limit"), "400");
  await type(field(grant, "Daily cost limit (USD)"), "3.75");
  await click(grant.querySelector<HTMLInputElement>('[role="switch"]')!);
  await settled(() => grant.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
  await type(field(team, "Daily token limit"), "0");
  expect(button(team, "Save Team key quota").disabled).toBe(true);
  await type(field(team, "Daily token limit"), "500");
  await type(field(team, "Daily cost limit (USD)"), "");
  await settled(() => team.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
  const body = (path: string) => JSON.parse(String(fetchMock.mock.calls.find(([url, init]) => String(url) === path && init?.method === "PUT")?.[1]?.body));
  expect(body(grantPath)).toMatchObject({ dailyTokenLimit: 400, dailyCostLimitUsd: 3.75 });
  expect(body(quotaPath)).toMatchObject({ dailyTokenLimit: 500, dailyCostLimitUsd: null });
});
